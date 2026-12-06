/**
 * Profile connections, like Discord's: accounts you link and choose to show on your profile.
 *
 * Link providers (handle only, shown as "not verified"): youtube, twitch, x, instagram, tiktok,
 * reddit, steam, bluesky, linkedin, website.
 * Verified providers: github (from the GitHub integration) and spotify (OAuth with PKCE; shows
 * what you're listening to right now).
 *
 *   GET    /v1/me/connections
 *   PUT    /v1/me/connections/:provider        { handle?, visible? }
 *   DELETE /v1/me/connections/:provider
 *   GET    /v1/users/:id/connections           visible connections (+ now playing)
 *   GET    /v1/connections/spotify/start       { url } to send the browser to
 *   GET    /v1/connections/spotify/callback    Spotify redirects here
 */
import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { db } from "../../db/index.js";
import { config } from "../../config.js";
import { requireAuth } from "../auth/service.js";
import { assertId, badRequest, HttpError, notFound } from "../../lib/http.js";
import { seal, unseal } from "../../lib/seal.js";

export const LINK_PROVIDERS: Record<string, { label: string; url: (h: string) => string; re: RegExp }> = {
  youtube: { label: "YouTube", url: (h) => `https://www.youtube.com/@${h}`, re: /^[A-Za-z0-9._-]{3,40}$/ },
  twitch: { label: "Twitch", url: (h) => `https://www.twitch.tv/${h}`, re: /^[A-Za-z0-9_]{3,25}$/ },
  x: { label: "X", url: (h) => `https://x.com/${h}`, re: /^[A-Za-z0-9_]{1,15}$/ },
  instagram: { label: "Instagram", url: (h) => `https://www.instagram.com/${h}`, re: /^[A-Za-z0-9._]{1,30}$/ },
  tiktok: { label: "TikTok", url: (h) => `https://www.tiktok.com/@${h}`, re: /^[A-Za-z0-9._]{2,24}$/ },
  reddit: { label: "Reddit", url: (h) => `https://www.reddit.com/user/${h}`, re: /^[A-Za-z0-9_-]{3,20}$/ },
  steam: { label: "Steam", url: (h) => `https://steamcommunity.com/id/${h}`, re: /^[A-Za-z0-9_-]{2,32}$/ },
  bluesky: { label: "Bluesky", url: (h) => `https://bsky.app/profile/${h}`, re: /^[A-Za-z0-9.-]{3,253}$/ },
  linkedin: { label: "LinkedIn", url: (h) => `https://www.linkedin.com/in/${h}`, re: /^[A-Za-z0-9-]{3,100}$/ },
  website: { label: "Website", url: (h) => h, re: /^https:\/\/[^\s<>"']{4,200}$/ },
};
const VERIFIED = new Set(["github", "spotify"]);

const spotify = () => ({
  id: process.env.SPOTIFY_CLIENT_ID?.trim() || "",
  secret: process.env.SPOTIFY_CLIENT_SECRET?.trim() || "",
  redirect:
    process.env.SPOTIFY_REDIRECT_URI?.trim() ||
    `${(() => {
      try {
        return new URL(config.appUrl.replace(/#.*$/, "")).origin;
      } catch {
        return "http://localhost:5173";
      }
    })()}/api/v1/connections/spotify/callback`,
});
const appBase = () => config.appUrl.replace(/\/?#?$/, "");

let fetchImpl: typeof fetch = (...a) => fetch(...a);
export function setConnectionsFetch(f: typeof fetch | null) {
  fetchImpl = f ?? ((...a) => fetch(...a));
}

function sign(payload: string) {
  return createHmac("sha256", config.jwtSecret).update(`spotify-state:${payload}`).digest("base64url");
}

interface Row {
  provider: string;
  handle: string | null;
  url: string | null;
  visible: boolean;
  verified: boolean;
  meta: any;
}
const view = (r: Row) => ({
  provider: r.provider,
  handle: r.handle,
  url: r.url,
  visible: r.visible,
  verified: r.verified,
  label: LINK_PROVIDERS[r.provider]?.label ?? (r.provider === "github" ? "GitHub" : r.provider === "spotify" ? "Spotify" : r.provider),
});

async function list(userId: string, onlyVisible: boolean): Promise<Row[]> {
  const rows = await db.query<Row>(
    `SELECT provider, handle, url, visible, verified, meta FROM user_connections WHERE user_id = $1 ${onlyVisible ? "AND visible" : ""} ORDER BY created_at ASC`,
    [userId],
  );
  // GitHub comes from the integration so it is verified by GitHub itself.
  const gh = await db.one<{ meta: any }>(`SELECT meta FROM user_secrets WHERE user_id = $1 AND kind = 'github'`, [userId]);
  const login = gh && (typeof gh.meta === "string" ? JSON.parse(gh.meta) : gh.meta)?.login;
  if (login && !rows.some((r) => r.provider === "github")) {
    const hidden = await db.one(`SELECT 1 FROM user_connections WHERE user_id = $1 AND provider = 'github-hidden'`, [userId]);
    if (!onlyVisible || !hidden) rows.unshift({ provider: "github", handle: login, url: `https://github.com/${login}`, visible: !hidden, verified: true, meta: {} });
  }
  return rows.filter((r) => r.provider !== "github-hidden");
}

/* ---------- Spotify ---------- */

const nowCache = new Map<string, { at: number; v: unknown }>();

async function spotifyToken(userId: string): Promise<string | null> {
  const s = spotify();
  const row = await db.one<{ sealed: string }>(`SELECT sealed FROM user_secrets WHERE user_id = $1 AND kind = 'spotify'`, [userId]);
  if (!row || !s.id) return null;
  const tok = JSON.parse(unseal(row.sealed, `spotify:${userId}`) ?? "null") as { access: string; refresh: string; exp: number } | null;
  if (!tok) return null;
  if (tok.exp - 60_000 > Date.now()) return tok.access;
  const body = new URLSearchParams({ grant_type: "refresh_token", refresh_token: tok.refresh, client_id: s.id });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (s.secret) headers.authorization = `Basic ${Buffer.from(`${s.id}:${s.secret}`).toString("base64")}`;
  const r = await fetchImpl("https://accounts.spotify.com/api/token", { method: "POST", headers, body });
  if (!r.ok) return null;
  const j = (await r.json()) as any;
  const next = { access: j.access_token, refresh: j.refresh_token || tok.refresh, exp: Date.now() + (j.expires_in ?? 3600) * 1000 };
  await db.query(`UPDATE user_secrets SET sealed = $3, updated_at = now() WHERE user_id = $1 AND kind = $2`, [userId, "spotify", seal(JSON.stringify(next), `spotify:${userId}`)]);
  return next.access;
}

export async function nowPlaying(userId: string) {
  const hit = nowCache.get(userId);
  if (hit && Date.now() - hit.at < 15_000) return hit.v;
  let v: unknown = null;
  try {
    const token = await spotifyToken(userId);
    if (token) {
      const r = await fetchImpl("https://api.spotify.com/v1/me/player/currently-playing", { headers: { authorization: `Bearer ${token}` } });
      if (r.status === 200) {
        const j = (await r.json()) as any;
        const t = j?.item;
        if (t && j.is_playing)
          v = {
            title: String(t.name ?? "").slice(0, 200),
            artists: (t.artists ?? []).map((a: any) => String(a.name ?? "")).slice(0, 5),
            album: String(t.album?.name ?? "").slice(0, 200),
            art: t.album?.images?.[1]?.url ?? t.album?.images?.[0]?.url ?? null,
            url: t.external_urls?.spotify ?? null,
            progress_ms: Number(j.progress_ms ?? 0),
            duration_ms: Number(t.duration_ms ?? 0),
            at: new Date().toISOString(),
          };
      }
    }
  } catch {
    v = null;
  }
  if (nowCache.size > 2000) nowCache.clear();
  nowCache.set(userId, { at: Date.now(), v });
  return v;
}

export async function connectionRoutes(app: FastifyInstance) {
  app.get("/v1/me/connections", { preHandler: requireAuth }, async (req) => {
    const rows = await list(req.auth.id, false);
    return {
      connections: rows.map(view),
      providers: [
        { id: "spotify", label: "Spotify", verified: true, available: !!spotify().id },
        { id: "github", label: "GitHub", verified: true, available: true },
        ...Object.entries(LINK_PROVIDERS).map(([id, p]) => ({ id, label: p.label, verified: false, available: true })),
      ],
    };
  });

  app.put("/v1/me/connections/:provider", { preHandler: requireAuth }, async (req) => {
    const provider = String((req.params as any).provider);
    const b = (req.body ?? {}) as any;
    if (provider === "github") {
      // Show or hide the verified GitHub account.
      if (b.visible === false) await db.query(`INSERT INTO user_connections (user_id, provider, visible) VALUES ($1, 'github-hidden', false) ON CONFLICT DO NOTHING`, [req.auth.id]);
      else await db.query(`DELETE FROM user_connections WHERE user_id = $1 AND provider = 'github-hidden'`, [req.auth.id]);
      return { connections: (await list(req.auth.id, false)).map(view) };
    }
    if (provider === "spotify") {
      if (typeof b.visible !== "boolean") throw badRequest("visible is required");
      const r = await db.query(`UPDATE user_connections SET visible = $3 WHERE user_id = $1 AND provider = $2 RETURNING 1`, [req.auth.id, provider, b.visible]);
      if (!r.length) throw notFound("Spotify isn't connected");
      return { connections: (await list(req.auth.id, false)).map(view) };
    }
    const p = LINK_PROVIDERS[provider];
    if (!p) throw badRequest("Unknown connection", "unknown_provider");
    const handle = typeof b.handle === "string" ? b.handle.trim().replace(/^@/, "") : "";
    if (!p.re.test(handle)) throw badRequest(provider === "website" ? "Use a full https:// link" : `That doesn't look like a ${p.label} name`, "bad_handle");
    const visible = b.visible !== false;
    await db.query(
      `INSERT INTO user_connections (user_id, provider, handle, url, visible, verified) VALUES ($1, $2, $3, $4, $5, false)
       ON CONFLICT (user_id, provider) DO UPDATE SET handle = EXCLUDED.handle, url = EXCLUDED.url, visible = EXCLUDED.visible`,
      [req.auth.id, provider, handle, p.url(handle), visible],
    );
    return { connections: (await list(req.auth.id, false)).map(view) };
  });

  app.delete("/v1/me/connections/:provider", { preHandler: requireAuth }, async (req) => {
    const provider = String((req.params as any).provider);
    await db.query(`DELETE FROM user_connections WHERE user_id = $1 AND provider = $2`, [req.auth.id, provider]);
    if (provider === "spotify") {
      await db.query(`DELETE FROM user_secrets WHERE user_id = $1 AND kind IN ('spotify')`, [req.auth.id]);
      nowCache.delete(req.auth.id);
    }
    return { connections: (await list(req.auth.id, false)).map(view) };
  });

  app.get("/v1/users/:id/connections", { preHandler: requireAuth }, async (req) => {
    const id = assertId((req.params as any).id, "User");
    const u = await db.one<{ profile_visibility: string | null }>(`SELECT profile_visibility FROM users WHERE id = $1 AND deleted_at IS NULL`, [id]);
    if (!u) throw notFound("User not found");
    const rows = await list(id, id !== req.auth.id);
    const hasSpotify = rows.some((r) => r.provider === "spotify" && (r.visible || id === req.auth.id));
    return { connections: rows.map(view), now_playing: hasSpotify ? await nowPlaying(id) : null };
  });

  app.get("/v1/connections/spotify/start", { preHandler: requireAuth }, async (req) => {
    const s = spotify();
    if (!s.id) throw new HttpError(503, "not_configured", "Spotify isn't set up on this server yet.");
    const verifier = randomBytes(48).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const payload = Buffer.from(JSON.stringify({ u: req.auth.id, v: verifier, e: Date.now() + 10 * 60_000 })).toString("base64url");
    // The verifier rides in the signed state, sealed so it can't be read in transit logs.
    const sealed = seal(payload, "spotify-state");
    const state = `${Buffer.from(sealed).toString("base64url")}.${sign(sealed)}`;
    const q = new URLSearchParams({
      client_id: s.id,
      response_type: "code",
      redirect_uri: s.redirect,
      code_challenge_method: "S256",
      code_challenge: challenge,
      scope: "user-read-currently-playing user-read-playback-state",
      state,
    });
    return { url: `https://accounts.spotify.com/authorize?${q}` };
  });

  app.get("/v1/connections/spotify/callback", async (req, reply) => {
    const back = (r: string) => reply.redirect(`${appBase()}/settings/connections?spotify=${r}`);
    const q = req.query as any;
    if (q.error) return back("denied");
    const [b64, sig] = String(q.state ?? "").split(".");
    let sealed = "";
    try {
      sealed = Buffer.from(b64 ?? "", "base64url").toString();
    } catch {
      return back("error");
    }
    const good = sig && sign(sealed);
    if (!good || good.length !== sig.length || !timingSafeEqual(Buffer.from(good), Buffer.from(sig))) return back("error");
    const st = JSON.parse(Buffer.from(unseal(sealed, "spotify-state") ?? "", "base64url").toString() || "null") as { u: string; v: string; e: number } | null;
    if (!st || st.e < Date.now() || typeof q.code !== "string") return back("expired");
    const s = spotify();
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
    if (s.secret) headers.authorization = `Basic ${Buffer.from(`${s.id}:${s.secret}`).toString("base64")}`;
    const r = await fetchImpl("https://accounts.spotify.com/api/token", {
      method: "POST",
      headers,
      body: new URLSearchParams({ grant_type: "authorization_code", code: q.code, redirect_uri: s.redirect, client_id: s.id, code_verifier: st.v }),
    });
    if (!r.ok) return back("error");
    const j = (await r.json()) as any;
    const me = await fetchImpl("https://api.spotify.com/v1/me", { headers: { authorization: `Bearer ${j.access_token}` } }).then((x) => (x.ok ? (x.json() as any) : null));
    const tok = { access: j.access_token, refresh: j.refresh_token, exp: Date.now() + (j.expires_in ?? 3600) * 1000 };
    await db.query(
      `INSERT INTO user_secrets (user_id, kind, sealed, meta) VALUES ($1, 'spotify', $2, $3)
       ON CONFLICT (user_id, kind) DO UPDATE SET sealed = EXCLUDED.sealed, meta = EXCLUDED.meta, updated_at = now()`,
      [st.u, seal(JSON.stringify(tok), `spotify:${st.u}`), JSON.stringify({ id: me?.id ?? null, name: me?.display_name ?? null })],
    );
    const handle = String(me?.display_name || me?.id || "Spotify").slice(0, 60);
    await db.query(
      `INSERT INTO user_connections (user_id, provider, handle, url, visible, verified) VALUES ($1, 'spotify', $2, $3, true, true)
       ON CONFLICT (user_id, provider) DO UPDATE SET handle = EXCLUDED.handle, url = EXCLUDED.url, verified = true`,
      [st.u, handle, me?.external_urls?.spotify ?? null],
    );
    nowCache.delete(st.u);
    return back("connected");
  });
}
