# @secrets/api

Fastify 5 API for Mercury. Run instructions, configuration and deploy notes are in the
[root README](../../README.md); every environment variable is in [.env.example](.env.example).

## Layout

| Path | What |
| --- | --- |
| `src/index.ts` | Boot: validate env (exit 78 on bad config), start, graceful shutdown on SIGTERM/SIGINT. |
| `src/app.ts` | Fastify setup: zod validation, OpenAPI, CORS allow-list, redacted pino logs, `/health`, `/ready`. |
| `src/config.ts` | Environment schema and production rules. |
| `src/db` | Postgres or PGlite, migration runner, first-boot seed. |
| `src/modules/auth` | Auth v2 per `packages/shared/src/auth.ts`: argon2id, 15-minute access JWT, rotating refresh cookie with reuse detection, device sessions, verify and reset tokens. |
| `src/modules/mail` | Resend, SMTP or console mailer and the email copy. |
| `src/modules/realtime` | `/v1/ws`: first-frame auth, schema-checked frames, heartbeat, sync, Redis fan-out. |
| `src/lib/rate.ts` | Rate limits, in memory or in Redis when `REDIS_URL` is set. |
| `src/lib/audit.ts` | Audit log writes (signup, sign-in, refresh reuse, password changes, session revokes). |
| `migrations` | `NNN_name.sql`, applied once each in order; editing an applied file stops boot. |
| `test` | Vitest integration tests with `app.inject` against in-memory PGlite. |
| `e2e` | Playwright API test against a real server. |

## Auth endpoints

All under `/v1/auth`: `signup` (202), `login`, `refresh`, `logout`, `sessions`, `sessions/:id`,
`sessions/revoke-others`, `username/:name`, `verify`, `verify/resend` (202), `password/forgot` (202),
`password/reset`, `password/change`, `service-token`. Request and response shapes are in
`packages/shared/src/auth.ts` and in `/docs/openapi.json`.

## WebSocket

Connect to `/v1/ws` and send `{ "t": "auth", "token": "<access token>" }` within 5 seconds.
The server answers `{ "t": "ready" }`. A bad or missing token closes with 4001, a timeout with 4008.
Bad frames get `{ "t": "error", "code": "bad_frame" }` and the socket stays open. Sends are
idempotent on `client_msg_id`. `sync` with a `since` cursor returns what was missed.
