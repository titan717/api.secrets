# Changelog

## 0.2.0 (unreleased, branch cook/round-01-backend)

### Added
- Auth v2 per the Mercury plan: sign up with username, email and password (202, enumeration-safe);
  sign in with username or email; argon2id hashing with bcrypt hashes upgraded on next sign-in;
  15-minute access JWT `{ sub, username, did, typ, ver, iat, exp }`; rotating refresh token in an
  HttpOnly cookie with reuse detection; device sessions list and revoke; email verification and
  password reset with hashed, single-use, expiring tokens; password change; service tokens.
- Reserved usernames, case-insensitive.
- Rate limits per IP and per account, in memory or in Redis.
- Audit log table for signup, sign-in, refresh reuse, password change and reset, session revoke.
- Mailer: Resend, SMTP or console, with a development outbox at `/v1/dev/outbox`.
- Environment validation at boot with production rules (no dev secret, no `CORS_ORIGIN=*`).
- Redacted structured logs, `/health`, `/ready`, `/docs/openapi.json`, graceful shutdown.
- Versioned, checksummed SQL migrations in `apps/api/migrations`.
- WebSocket first-frame auth, schema-checked frames, close codes 4001 and 4008.
- Onboarding state on `GET /v1/me` and `PATCH /v1/me`.
- Vitest integration suite, Playwright API e2e, eslint, CI for api and shared, multi-stage Dockerfile.

### Changed
- Existing v1 sessions are revoked by migration 010; everyone signs in again once.
- Wrong current password on account delete and password change returns 400 `wrong_password`, not 401.
- The API no longer serves the legacy web build. The frontend of record is titan717/mercury.
- Seed copy uses the Mercury name. The house account keeps the username `secrets`.
- Node 22 in Docker and CI.

### Removed
- v1 auth routes: `/v1/auth/google` (unverified email sign-in), `/v1/auth/session`,
  `/v1/auth/username-available`, `/v1/auth/verify-email`, `/v1/auth/resend-verification`,
  `/v1/auth/forgot-password`, `/v1/auth/reset-password` and the `dev_token` fields. v2 equivalents
  are listed in `packages/shared/src/auth.ts`.
- `SERVE_WEB` and `WEB_DIST` static serving.
