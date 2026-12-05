/**
 * Fixed-window rate limits. In memory per instance by default; shared through Redis
 * (INCR + PEXPIRE) when REDIS_URL is set, so limits hold across instances.
 */
import { tooMany } from "./http.js";
import { redis } from "./redis.js";

export interface Rule {
  name: string;
  max: number;
  windowMs: number;
}

interface Hit {
  count: number;
  resetAt: number;
}

const mem = new Map<string, Hit>();
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of mem) if (v.resetAt <= now) mem.delete(k);
}, 60_000).unref();

async function bump(key: string, windowMs: number, by = 1): Promise<Hit> {
  const r = redis();
  if (r) {
    try {
      const k = `mercury:rl:${key}`;
      const res = await r.multi().incrby(k, by).pexpire(k, windowMs, "NX").pttl(k).exec();
      const count = Number(res?.[0]?.[1] ?? 0);
      const ttl = Number(res?.[2]?.[1] ?? windowMs);
      return { count, resetAt: Date.now() + (ttl > 0 ? ttl : windowMs) };
    } catch {
      /* Redis hiccup: fall back to this instance's memory for the request */
    }
  }
  const now = Date.now();
  let h = mem.get(key);
  if (!h || h.resetAt <= now) mem.set(key, (h = { count: 0, resetAt: now + windowMs }));
  h.count += by;
  return { ...h };
}

async function peek(key: string): Promise<Hit | null> {
  const r = redis();
  if (r) {
    try {
      const k = `mercury:rl:${key}`;
      const [v, ttl] = await Promise.all([r.get(k), r.pttl(k)]);
      if (v === null) return null;
      return { count: Number(v), resetAt: Date.now() + Math.max(0, ttl) };
    } catch {
      /* fall through */
    }
  }
  const h = mem.get(key);
  return h && h.resetAt > Date.now() ? { ...h } : null;
}

async function clear(key: string) {
  mem.delete(key);
  const r = redis();
  if (r) await r.del(`mercury:rl:${key}`).catch(() => {});
}

/** Count one attempt; throws 429 (with retry-after) once the window is full. */
export async function hit(rule: Rule, subject: string): Promise<void> {
  const h = await bump(`${rule.name}:${subject}`, rule.windowMs);
  if (h.count > rule.max) throw tooMany((h.resetAt - Date.now()) / 1000);
}

/** Throws 429 if the subject is already over the limit, without counting. */
export async function check(rule: Rule, subject: string): Promise<void> {
  const h = await peek(`${rule.name}:${subject}`);
  if (h && h.count >= rule.max) throw tooMany((h.resetAt - Date.now()) / 1000);
}

/** Count without throwing (e.g. record a failed login). */
export async function record(rule: Rule, subject: string): Promise<void> {
  await bump(`${rule.name}:${subject}`, rule.windowMs);
}

export const reset = (rule: Rule, subject: string) => clear(`${rule.name}:${subject}`);

/** Test helper: forget every in-memory counter. */
export function resetAllLimits() {
  mem.clear();
}

const MIN = 60_000;
export const rules = {
  loginIp: { name: "login_ip", max: 30, windowMs: 5 * MIN },
  /** Failed sign-ins per account; a success clears it. */
  loginAccount: { name: "login_acct", max: 5, windowMs: 15 * MIN },
  signupIp: { name: "signup_ip", max: 10, windowMs: 60 * MIN },
  signupEmail: { name: "signup_email", max: 3, windowMs: 60 * MIN },
  forgotIp: { name: "forgot_ip", max: 10, windowMs: 15 * MIN },
  forgotEmail: { name: "forgot_email", max: 3, windowMs: 60 * MIN },
  resetIp: { name: "reset_ip", max: 20, windowMs: 15 * MIN },
  verifyIp: { name: "verify_ip", max: 30, windowMs: 15 * MIN },
  resendIp: { name: "resend_ip", max: 10, windowMs: 15 * MIN },
  resendSubject: { name: "resend_subj", max: 3, windowMs: 60 * MIN },
  refreshIp: { name: "refresh_ip", max: 120, windowMs: 5 * MIN },
  usernameIp: { name: "username_ip", max: 120, windowMs: MIN },
  passwordChange: { name: "pw_change", max: 5, windowMs: 15 * MIN },
  wsAuthIp: { name: "ws_auth_ip", max: 60, windowMs: MIN },
} satisfies Record<string, Rule>;

/** Legacy synchronous limiter used by data routes (per instance). */
export function limiter(max: number, windowMs: number) {
  const hits = new Map<string, Hit>();
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  }, windowMs).unref();
  return (key: string) => {
    const now = Date.now();
    let h = hits.get(key);
    if (!h || h.resetAt <= now) hits.set(key, (h = { count: 0, resetAt: now + windowMs }));
    if (++h.count > max) throw tooMany((h.resetAt - now) / 1000, "Too many requests, slow down a little.");
  };
}

export const sendLimit = limiter(30, 10_000); // per user: messages per 10s
