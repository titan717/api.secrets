/**
 * Integrations kept server-side so the browser never stores a third-party token.
 *
 * GitHub: the user pastes a fine-grained token once. We verify it with GitHub, seal it with
 * AES-256-GCM (lib/seal.ts) and only ever return the account it belongs to. Agents read it
 * server-side through `githubToken(userId)`.
 */
import type { FastifyInstance } from "fastify";
import { db } from "../../db/index.js";
import { badRequest, HttpError } from "../../lib/http.js";
import { seal, unseal } from "../../lib/seal.js";
import { requireAuth } from "../auth/service.js";

interface GhProfile {
  login: string;
  name: string | null;
  avatar_url: string;
  html_url: string;
  public_repos: number;
}
interface GhRepo {
  id: number;
  full_name: string;
  private: boolean;
  html_url: string;
  language: string | null;
  pushed_at: string;
  stargazers_count: number;
}

let fetchImpl: typeof fetch = (...a) => fetch(...a);
export function setGithubFetch(f: typeof fetch | null) {
  fetchImpl = f ?? ((...a) => fetch(...a));
}

async function gh<T>(path: string, token: string): Promise<T> {
  const r = await fetchImpl(`https://api.github.com${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "mercury-api" },
  });
  if (r.status === 401) throw new HttpError(400, "github_rejected", "GitHub didn't accept that token. Check it hasn't expired and was copied whole.");
  if (r.status === 403 || r.status === 429) throw new HttpError(429, "github_rate_limited", "GitHub is rate-limiting this token. Give it a minute.");
  if (!r.ok) throw new HttpError(502, "github_error", `GitHub answered ${r.status}.`);
  return (await r.json()) as T;
}

const aad = (userId: string) => `github:${userId}`;

export async function githubToken(userId: string): Promise<string | null> {
  const row = await db.one<{ sealed: string }>(`SELECT sealed FROM user_secrets WHERE user_id = $1 AND kind = 'github'`, [userId]);
  return row ? unseal(row.sealed, aad(userId)) : null;
}

async function account(token: string) {
  const [profile, repos] = await Promise.all([
    gh<GhProfile>("/user", token),
    gh<GhRepo[]>("/user/repos?sort=pushed&per_page=6&affiliation=owner,collaborator", token).catch(() => [] as GhRepo[]),
  ]);
  const pick = ({ login, name, avatar_url, html_url, public_repos }: GhProfile) => ({ login, name, avatar_url, html_url, public_repos });
  return {
    profile: pick(profile),
    repos: repos.map(({ id, full_name, private: p, html_url, language, pushed_at, stargazers_count }) => ({ id, full_name, private: p, html_url, language, pushed_at, stargazers_count })),
  };
}

export async function integrationRoutes(app: FastifyInstance) {
  app.get("/v1/integrations/github", { preHandler: requireAuth }, async (req) => {
    const t = await githubToken(req.auth.id);
    if (!t) return { connected: false as const };
    try {
      return { connected: true as const, ...(await account(t)) };
    } catch (e) {
      if (e instanceof HttpError && e.error === "github_rejected") {
        await db.query(`DELETE FROM user_secrets WHERE user_id = $1 AND kind = 'github'`, [req.auth.id]);
        return { connected: false as const, reason: "expired" as const };
      }
      throw e;
    }
  });

  app.put("/v1/integrations/github", { preHandler: requireAuth }, async (req) => {
    const raw = (req.body as any)?.token;
    if (typeof raw !== "string" || raw.trim().length < 20 || raw.length > 400) throw badRequest("Paste the whole GitHub token", "invalid_token");
    const t = raw.trim();
    const acc = await account(t);
    await db.query(
      `INSERT INTO user_secrets (user_id, kind, sealed, meta, updated_at) VALUES ($1, 'github', $2, $3::jsonb, now())
       ON CONFLICT (user_id, kind) DO UPDATE SET sealed = EXCLUDED.sealed, meta = EXCLUDED.meta, updated_at = now()`,
      [req.auth.id, seal(t, aad(req.auth.id)), JSON.stringify({ login: acc.profile.login })],
    );
    return { connected: true as const, ...acc };
  });

  app.delete("/v1/integrations/github", { preHandler: requireAuth }, async (req) => {
    await db.query(`DELETE FROM user_secrets WHERE user_id = $1 AND kind = 'github'`, [req.auth.id]);
    return { ok: true as const };
  });
}

/**
 * ICE servers for peer-to-peer calls. Public STUN always; TURN relays (for strict NATs) when the
 * server has them: Cloudflare TURN (short-lived credentials minted per call) or static TURN_*.
 */
export async function iceServers(): Promise<{ urls: string | string[]; username?: string; credential?: string }[]> {
  const stun = { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] };
  const keyId = process.env.CF_TURN_KEY_ID?.trim();
  const apiToken = process.env.CF_TURN_API_TOKEN?.trim();
  if (keyId && apiToken) {
    try {
      const r = await fetchImpl(`https://rtc.live.cloudflare.com/v1/turn/keys/${keyId}/credentials/generate-ice-servers`, {
        method: "POST",
        headers: { authorization: `Bearer ${apiToken}`, "content-type": "application/json" },
        body: JSON.stringify({ ttl: 4 * 3600 }),
      });
      if (r.ok) {
        const j = (await r.json()) as { iceServers?: { urls: string | string[]; username?: string; credential?: string }[] };
        if (j.iceServers?.length) return j.iceServers;
      }
    } catch {
      /* fall through to STUN */
    }
  }
  const urls = process.env.TURN_URLS?.split(",").map((s) => s.trim()).filter(Boolean);
  if (urls?.length) return [stun, { urls, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL }];
  return [stun];
}

export async function callRoutes(app: FastifyInstance) {
  app.get("/v1/calls/ice", { preHandler: requireAuth }, async () => ({ ice_servers: await iceServers() }));
}
