# api.secrets

The backend for Mercury: a Fastify 5 API with REST, WebSockets, accounts, docks and attachments.
The frontend of record is [titan717/mercury](https://github.com/titan717/mercury), hosted separately.

## Run it

```bash
corepack enable
pnpm install --filter @secrets/api... --filter @secrets/shared
pnpm dev
```

The API listens on http://localhost:8080 with no configuration: an embedded Postgres (PGlite in
`apps/api/data/pglite`), in-process WebSocket fan-out and a console mailer. Mail that would be sent
is printed to the log and kept at `GET /v1/dev/outbox?to=<email>` so you can open verify and reset
links. CORS allows `localhost` and `127.0.0.1` on ports 5173 and 4173 with credentials.

## What is here

| Path | What |
| --- | --- |
| `apps/api` | Fastify API. Auth v2, users, conversations, docks, messages, attachments, realtime. |
| `apps/api/migrations` | Versioned SQL migrations, applied in order at boot, checksummed. |
| `packages/shared` | Contract shared with the client: `auth.ts`, `api.ts`, `ws.ts`, `types.ts`. |
| `apps/web` | Legacy client, kept for reference only. Not built or deployed from here. |

Related: [voice.secretsapi](https://github.com/titan717/voice.secretsapi) reads the same access
token (HS256, `sub`, `username`, `did`) through a shared `JWT_SECRET`.

## Checks

```bash
pnpm typecheck && pnpm lint && pnpm test && pnpm build
pnpm test:e2e     # starts the API on :8197 and runs sign up, verify, sign in, socket, send, ack
```

The OpenAPI document is served at `/docs/openapi.json`; `pnpm --filter @secrets/api openapi`
writes it to a file. Liveness is `/health`; readiness, with database, Redis and mailer status, is `/ready`.

## Configure

Every variable is documented in [`apps/api/.env.example`](apps/api/.env.example). The API reads
the process environment and refuses to boot with a clear list of problems when the config is
wrong. In production it requires a `JWT_SECRET` of at least 32 characters that is not the dev
secret, an explicit `CORS_ORIGIN` allow-list (never `*`), `APP_URL`, `MAIL_FROM`, and Resend
(`RESEND_API_KEY`) or SMTP (`SMTP_URL`).

## Deploy

- Docker: `docker build -t mercury-api .` builds a small non-root image that runs `node dist/index.js` on port 8080.
- Render: `render.yaml` runs the Dockerfile with Postgres and Redis. Set `CORS_ORIGIN`, `APP_URL`, `MAIL_FROM` and `RESEND_API_KEY`.
- Railway: `railway.json` builds the Dockerfile and checks `/ready`. Add Postgres and set the same variables.

The refresh token lives in an HttpOnly cookie scoped to `/v1/auth`. In production it is
`SameSite=None; Secure` so a separately hosted app can refresh. Browsers that block third-party
cookies (Safari) will drop it when the app and API are on different sites, so serve the API on a
sibling subdomain of the app, for example `app.example.com` and `api.example.com`.

## Privacy

Messages are stored on the server and are not end-to-end encrypted. Passwords are hashed with
argon2id; verify, reset and refresh tokens are stored only as hashes.
