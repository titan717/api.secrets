/**
 * Password hashing: argon2id (OWASP 2024 profile: 19 MiB, t=2, p=1). Legacy bcrypt
 * hashes from v1 still verify, and are re-hashed to argon2id on the next good sign-in.
 */
import { hash, verify } from "@node-rs/argon2";
import bcrypt from "bcryptjs";

const ARGON = { memoryCost: 19_456, timeCost: 2, parallelism: 1, outputLen: 32 } as const;

export const hashPassword = (pw: string) => hash(pw, ARGON);

export const isLegacyHash = (h: string) => /^\$2[aby]\$/.test(h);

/** A real argon2id hash of a random string: verifying against it costs the same as a real check. */
let dummy: Promise<string> | null = null;
const dummyHash = () => (dummy ??= hashPassword(`dummy-${Math.random()}-${Date.now()}`));

/** Constant-work check. Pass `null` when the account doesn't exist. */
export async function verifyPassword(pw: string, stored: string | null): Promise<boolean> {
  if (!stored || stored === "!") {
    await verify(await dummyHash(), pw).catch(() => false);
    return false;
  }
  if (isLegacyHash(stored)) return bcrypt.compare(pw, stored);
  try {
    return await verify(stored, pw);
  } catch {
    return false;
  }
}
