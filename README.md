# api.secrets

> Your world. Your people. Your space.

pnpm TypeScript monorepo for **Secrets**:

| Path | What |
| --- | --- |
| `apps/api` | Fastify backend — auth, profiles, realtime messaging (WebSockets), Docks, attachments. Serves the web build in production. |
| `apps/web` | Legacy React + Vite client (violet-on-black). **Do not edit** — the new frontend lives in titan717/secrets and is hosted separately. |
| `packages/shared` | Shared types: message envelope, REST routes, WS frames, AI and voice contracts. |

Related repos: [docs.secrets](https://github.com/titan717/docs.secrets) · [ai.secrets](https://github.com/titan717/ai.secrets) · [voice.secretsapi](https://github.com/titan717/voice.secretsapi)

## Run locally

```bash
corepack enable
pnpm install
pnpm dev        # api on :8080, web on :5173
```

No database needed for a first run: without `DATABASE_URL` the API uses embedded Postgres (PGlite) in `./data`. Without `REDIS_URL` WebSocket fan-out is in-process.

## Supabase (auth, database, storage)

Mercury runs on Supabase in production. Set these and restart; no code changes:

| Variable | Where to find it | What it turns on |
| --- | --- | --- |
| `DATABASE_URL` | Project settings → Database → Connection string (Session pooler, port 5432) | All data in Supabase Postgres. Migrations run on boot. |
| `SUPABASE_URL` | Project settings → API → Project URL | Supabase Auth and Storage (needs the service key) |
| `SUPABASE_SERVICE_ROLE_KEY` | Project settings → API → `service_role` key. Server only, never ship it to a browser. | Sign-up, sign-in and password changes go through Supabase Auth. Uploads go to Storage. |
| `SUPABASE_ANON_KEY` | Project settings → API → `anon` key | Used for password checks (optional, falls back to the service key) |
| `SUPABASE_JWT_SECRET` | Project settings → API → JWT secret | `supabase-js` access tokens work as API bearer tokens |
| `SUPABASE_BUCKET` | Optional, default `attachments` | Private bucket, created on first boot |

How it behaves:

- **Username and email sign-in stay the same.** People sign up with a username, a password and an optional email. Supabase Auth keeps the password; Mercury keeps the profile, devices and the username. Accounts without an email get an internal address that never receives mail.
- **Existing accounts move over on their own.** Someone who signed up before Supabase was switched on keeps signing in as usual; the first successful sign-in creates their Supabase identity with the password they just typed.
- **Devices still work.** Every sign-in is a device you can see and sign out under Settings → Devices, including sessions opened with `supabase-js`.
- **Row level security is on for every table.** The public anon key can't read Mercury's tables through the Supabase REST API. The server connects as the database owner.
- **Deleting an account deletes the Supabase identity** so the email can be used again.
- Realtime stays on Mercury's own WebSocket server (with Redis when `REDIS_URL` is set) because it carries end-to-end-encrypted payloads and typing and presence.

Without `SUPABASE_URL` the server falls back to local bcrypt passwords and stores uploads in Postgres, which is what `pnpm dev` and the tests use.

## Deploy (one click)

Static web serving is opt-in: the API only serves `apps/web/dist` when the dist exists and `SERVE_WEB` is not `"0"`. With the new frontend hosted separately, leave `SERVE_WEB` unset or `0`.


[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/titan717/api.secrets)
[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/new/template?template=https://github.com/titan717/api.secrets)
[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/titan717/api.secrets&env=VITE_API_URL,VITE_AI_URL,VITE_VOICE_URL)

- **Render** (`render.yaml`): API + web on one service, with Postgres and Redis.
- **Railway** (`railway.json` + `Dockerfile`): API + web in one container. Add a Postgres plugin and set `DATABASE_URL` (optional).
- **Vercel** (`vercel.json`): web client only (Vercel cannot host the WebSocket server). Set `VITE_API_URL` to your Render/Railway API URL.

See `.env.example` for all variables.
