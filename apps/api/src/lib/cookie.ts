/**
 * Session cookie. The web app reaches the API through a same-origin proxy (`/api/*` on the app's
 * domain), so the session lives in a first-party, HttpOnly cookie that scripts can't read.
 *
 * - `__Host-` prefix in production: Secure, Path=/, no Domain, so subdomains can't overwrite it.
 * - SameSite=Lax: never sent on cross-site subrequests. Mutations also need the `x-mx-csrf`
 *   header and an allowed Origin (see `csrfGuard` in app.ts).
 * Bearer tokens still work for native clients, the CLI bridge and tests.
 */
import type { FastifyReply, FastifyRequest } from "fastify";
import { config, isProd } from "../config.js";

export const COOKIE_NAME = isProd || process.env.COOKIE_SECURE === "1" ? "__Host-mx_session" : "mx_session";
const secure = () => isProd || process.env.COOKIE_SECURE === "1";

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!(k in out)) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

export function sessionCookie(req: FastifyRequest): string | null {
  const c = parseCookies(req.headers.cookie)[COOKIE_NAME];
  return c && c.length < 4096 ? c : null;
}

function append(reply: FastifyReply, value: string) {
  const prev = reply.getHeader("set-cookie");
  const list = Array.isArray(prev) ? prev.map(String) : prev ? [String(prev)] : [];
  reply.header("set-cookie", [...list, value]);
}

export function setSessionCookie(reply: FastifyReply, token: string, maxAgeS = config.jwtTtl) {
  const attrs = [`${COOKIE_NAME}=${encodeURIComponent(token)}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${Math.max(0, Math.floor(maxAgeS))}`];
  if (secure()) attrs.push("Secure");
  append(reply, attrs.join("; "));
}

export function clearSessionCookie(reply: FastifyReply) {
  const attrs = [`${COOKIE_NAME}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure()) attrs.push("Secure");
  append(reply, attrs.join("; "));
}

/** The client asks for cookie sessions with `x-mx-session: cookie`. */
export const wantsCookie = (req: FastifyRequest) => req.headers["x-mx-session"] === "cookie";
