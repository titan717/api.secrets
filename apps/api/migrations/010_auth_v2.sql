-- Auth contract v2: rotating refresh tokens, device session metadata, audit log,
-- onboarding progress. Forward-only; safe to run on databases created by 001-009.

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS ip text;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS expires_at timestamptz;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS revoked_reason text;
CREATE INDEX IF NOT EXISTS sessions_user_active_idx ON sessions (user_id) WHERE revoked_at IS NULL;

-- v1 sessions carried 90-day bearer tokens. v2 access tokens have typ=access and v1
-- tokens are rejected, so close every v1 session (people sign in again once).
UPDATE sessions SET revoked_at = now(), revoked_reason = 'auth_v2_migration' WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id uuid PRIMARY KEY,
  session_id text NOT NULL REFERENCES sessions(device_id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  rotated_at timestamptz,
  replaced_by uuid
);
CREATE INDEX IF NOT EXISTS refresh_tokens_session_idx ON refresh_tokens (session_id);

ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding jsonb;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at timestamptz;

CREATE INDEX IF NOT EXISTS auth_tokens_user_kind_idx ON auth_tokens (user_id, kind) WHERE used_at IS NULL;

CREATE TABLE IF NOT EXISTS audit_log (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  event text NOT NULL,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  session_id text,
  ip text,
  user_agent text,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS audit_log_user_idx ON audit_log (user_id, at DESC);
CREATE INDEX IF NOT EXISTS audit_log_event_idx ON audit_log (event, at DESC);
