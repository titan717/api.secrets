import jwt from "jsonwebtoken";
import { ACCESS_TOKEN_TTL_S, SERVICE_TOKEN_TTL_S, type AccessClaims, type ServiceClaims } from "@secrets/shared";
import { config } from "../../config.js";

export interface Subject {
  sub: string;
  username: string;
  did: string;
}

/** Access JWT. Claims order and names are read by voice.secretsapi (sub, username, did). */
export function signAccess(s: Subject): string {
  return jwt.sign({ sub: s.sub, username: s.username, did: s.did, typ: "access", ver: 2 }, config.jwtSecret, {
    algorithm: "HS256",
    expiresIn: ACCESS_TOKEN_TTL_S,
  });
}

export function signService(s: Subject): string {
  return jwt.sign({ sub: s.sub, username: s.username, did: s.did, typ: "service", svc: true, ver: 2 }, config.jwtSecret, {
    algorithm: "HS256",
    expiresIn: SERVICE_TOKEN_TTL_S,
  });
}

export type VerifiedClaims = AccessClaims | ServiceClaims;

export type JwtCheck = { ok: true; claims: VerifiedClaims } | { ok: false; reason: "expired" | "invalid" };

export function readJwt(token: string): JwtCheck {
  try {
    const c = jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] }) as Partial<VerifiedClaims>;
    if (!c || typeof c !== "object" || !c.sub || !c.did || !c.username) return { ok: false, reason: "invalid" };
    if (c.ver !== 2 || (c.typ !== "access" && c.typ !== "service")) return { ok: false, reason: "invalid" };
    return { ok: true, claims: c as VerifiedClaims };
  } catch (e) {
    return { ok: false, reason: (e as Error).name === "TokenExpiredError" ? "expired" : "invalid" };
  }
}
