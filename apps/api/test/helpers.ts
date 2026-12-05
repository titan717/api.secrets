import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { loadConfig } from "../src/config.js";
import { createServer } from "../src/app.js";
import { resetAllLimits } from "../src/lib/rate.js";
import { clearOutbox, devOutbox } from "../src/modules/mail/mailer.js";

export const ORIGIN = "http://app.test";
export const JWT_SECRET = "test-secret-that-is-long-enough-for-hs256-0123456789";

export async function startApp(env: Record<string, string> = {}): Promise<FastifyInstance> {
  resetAllLimits();
  clearOutbox();
  const cfg = loadConfig({
    NODE_ENV: "test",
    PGLITE_DIR: "memory://",
    JWT_SECRET,
    CORS_ORIGIN: ORIGIN,
    APP_URL: ORIGIN,
    REFRESH_REUSE_GRACE_S: "0",
    ...env,
  });
  const app = await createServer(cfg);
  await app.ready();
  return app;
}

export const json = <T = any>(r: LightMyRequestResponse) => r.json() as T;

export function cookieOf(r: LightMyRequestResponse, name = "mercury_rt") {
  return (r.cookies as { name: string; value: string; maxAge?: number; path?: string; httpOnly?: boolean; sameSite?: string; secure?: boolean }[]).find(
    (c) => c.name === name,
  );
}

let seq = 0;
export const uniq = (p = "user") => `${p}${Date.now().toString(36).slice(-4)}${++seq}`;

export function lastMail(to: string, kind?: string) {
  return devOutbox().find((m) => m.to === to && (!kind || m.kind === kind)) ?? null;
}
export const mailToken = (to: string, kind: string) => {
  const m = lastMail(to, kind);
  return m?.link ? new URL(m.link).searchParams.get("token") : null;
};

export async function signup(app: FastifyInstance, username = uniq(), password = "correct horse battery") {
  const email = `${username}@example.com`;
  const r = await app.inject({ method: "POST", url: "/v1/auth/signup", payload: { username, email, password } });
  if (r.statusCode !== 202) throw new Error(`signup failed ${r.statusCode} ${r.body}`);
  return { username, email, password };
}

export async function login(app: FastifyInstance, identifier: string, password: string, headers: Record<string, string> = {}) {
  const r = await app.inject({ method: "POST", url: "/v1/auth/login", payload: { identifier, password }, headers });
  if (r.statusCode !== 200) throw new Error(`login failed ${r.statusCode} ${r.body}`);
  const body = r.json();
  return { token: body.access_token as string, sessionId: body.session_id as string, refresh: cookieOf(r)!.value, user: body.user, res: r };
}

/** Sign up and sign in. Returns bearer headers too. */
export async function account(app: FastifyInstance, username?: string) {
  const s = await signup(app, username);
  const l = await login(app, s.username, s.password);
  return { ...s, ...l, auth: { authorization: `Bearer ${l.token}` } };
}

export const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
