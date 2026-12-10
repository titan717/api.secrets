import type { Db } from "./index.js";

/** Plain SQL migrations. Append only; each runs once, in order, at boot. */
export const migrations: { id: string; sql: string }[] = [
  {
    id: "001_init",
    sql: `
CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY,
  username text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  display_name text NOT NULL,
  about text NOT NULL DEFAULT '',
  avatar_url text,
  accent text,
  is_bot boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  device_id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

CREATE TABLE IF NOT EXISTS docks (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  handle text NOT NULL UNIQUE,
  description text NOT NULL DEFAULT '',
  icon_url text,
  visibility text NOT NULL DEFAULT 'public',
  owner_id uuid NOT NULL REFERENCES users(id),
  invite_code text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS dock_members (
  dock_id uuid NOT NULL REFERENCES docks(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'member',
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (dock_id, user_id)
);
CREATE INDEX IF NOT EXISTS dock_members_user_idx ON dock_members(user_id);

CREATE TABLE IF NOT EXISTS conversations (
  id uuid PRIMARY KEY,
  kind text NOT NULL,
  title text,
  avatar_url text,
  dock_id uuid REFERENCES docks(id) ON DELETE CASCADE,
  dm_key text UNIQUE,
  created_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_message_at timestamptz
);
CREATE INDEX IF NOT EXISTS conversations_dock_idx ON conversations(dock_id);

CREATE TABLE IF NOT EXISTS conversation_members (
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL DEFAULT 'member',
  joined_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX IF NOT EXISTS conversation_members_user_idx ON conversation_members(user_id);

CREATE TABLE IF NOT EXISTS channels (
  id uuid PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
  dock_id uuid NOT NULL REFERENCES docks(id) ON DELETE CASCADE,
  name text NOT NULL,
  topic text NOT NULL DEFAULT '',
  position integer NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS channels_dock_name_idx ON channels(dock_id, name);

CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY,
  seq bigserial UNIQUE,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id uuid NOT NULL REFERENCES users(id),
  device_id text NOT NULL,
  ciphertext text NOT NULL,
  nonce text,
  client_msg_id text NOT NULL,
  reply_to uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  edited_at timestamptz,
  deleted_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (sender_id, client_msg_id)
);
CREATE INDEX IF NOT EXISTS messages_conv_seq_idx ON messages(conversation_id, seq DESC);
CREATE INDEX IF NOT EXISTS messages_created_idx ON messages(created_at);
CREATE INDEX IF NOT EXISTS messages_updated_idx ON messages(updated_at);

CREATE TABLE IF NOT EXISTS reactions (
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (message_id, user_id, emoji)
);

CREATE TABLE IF NOT EXISTS read_state (
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_read_message_id uuid,
  last_read_seq bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, user_id)
);

CREATE TABLE IF NOT EXISTS attachments (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mime text NOT NULL,
  size integer NOT NULL,
  width integer,
  height integer,
  name text,
  data bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
`,
  },
  {
    id: "002_pins",
    sql: `
CREATE TABLE IF NOT EXISTS pins (
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  pinned_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, message_id)
);
`,
  },
  {
    id: "003_last_seen",
    sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at timestamptz`,
  },
  {
    id: "004_moments",
    sql: `
CREATE TABLE IF NOT EXISTS moments (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  text text NOT NULL DEFAULT '',
  background text,
  attachment_id uuid REFERENCES attachments(id) ON DELETE SET NULL,
  visibility text NOT NULL DEFAULT 'all_friends',
  audience uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS moments_user_idx ON moments(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS moments_expires_idx ON moments(expires_at);

CREATE TABLE IF NOT EXISTS moment_views (
  moment_id uuid NOT NULL REFERENCES moments(id) ON DELETE CASCADE,
  viewer_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  viewed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (moment_id, viewer_id)
);

CREATE TABLE IF NOT EXISTS moment_settings (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  visibility text NOT NULL DEFAULT 'all_friends',
  audience uuid[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);
`,
  },
  {
    id: "005_notes",
    sql: `
CREATE TABLE IF NOT EXISTS note_folders (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  position integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS note_folders_user_idx ON note_folders(user_id);

CREATE TABLE IF NOT EXISTS notes (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  folder_id uuid REFERENCES note_folders(id) ON DELETE SET NULL,
  title text NOT NULL DEFAULT '',
  body text NOT NULL DEFAULT '',
  tags text[] NOT NULL DEFAULT '{}',
  pinned boolean NOT NULL DEFAULT false,
  starred boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notes_user_idx ON notes(user_id, updated_at DESC);
`,
  },
  {
    id: "006_tasks",
    sql: `
CREATE TABLE IF NOT EXISTS tasks (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  notes text NOT NULL DEFAULT '',
  due_date date,
  due_time text,
  priority text NOT NULL DEFAULT 'normal',
  done boolean NOT NULL DEFAULT false,
  done_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS tasks_user_due_idx ON tasks(user_id, done, due_date);
`,
  },
  {
    id: "007_vault",
    sql: `
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS private boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS vault_items (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attachment_id uuid NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
  name text NOT NULL,
  mime text NOT NULL,
  size integer NOT NULL,
  nonce text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vault_items_user_idx ON vault_items(user_id, created_at DESC);
`,
  },
  {
    id: "008_auth_extras",
    sql: `
ALTER TABLE users ADD COLUMN IF NOT EXISTS email text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS birthday date;
ALTER TABLE users ADD COLUMN IF NOT EXISTS status text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_visibility text NOT NULL DEFAULT 'public';
ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS users_email_uq ON users (lower(email)) WHERE email IS NOT NULL;
CREATE TABLE IF NOT EXISTS auth_tokens (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_tokens_lookup ON auth_tokens (kind, token_hash);
`,
  },
  {
    id: "009_notifications",
    sql: `
CREATE TABLE IF NOT EXISTS notifications (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  actor_id uuid REFERENCES users(id) ON DELETE SET NULL,
  conversation_id uuid REFERENCES conversations(id) ON DELETE CASCADE,
  dock_id uuid REFERENCES docks(id) ON DELETE CASCADE,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_user_idx ON notifications (user_id, created_at DESC);
`,
  },
  {
    id: "010_friends_changelog_ai",
    sql: `
CREATE TABLE IF NOT EXISTS friends (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  friend_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, friend_id)
);
CREATE INDEX IF NOT EXISTS friends_friend_idx ON friends (friend_id);
ALTER TABLE users ADD COLUMN IF NOT EXISTS changelog_seen text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_logins int NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until timestamptz;
CREATE TABLE IF NOT EXISTS ai_usage (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider text NOT NULL,
  model text NOT NULL,
  tokens_in int NOT NULL DEFAULT 0,
  tokens_out int NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_usage_user_idx ON ai_usage (user_id, created_at DESC);
`,
  },
  {
    id: "011_supabase",
    sql: `
ALTER TABLE users ADD COLUMN IF NOT EXISTS supabase_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS users_supabase_id_uq ON users (supabase_id) WHERE supabase_id IS NOT NULL;
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS storage_key text;
ALTER TABLE attachments ALTER COLUMN data DROP NOT NULL;
`,
  },
  {
    id: "012_user_secrets",
    sql: `
CREATE TABLE IF NOT EXISTS user_secrets (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  sealed text NOT NULL,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, kind)
);
`,
  },
  {
    id: "013_profile_banner",
    sql: `
ALTER TABLE users ADD COLUMN IF NOT EXISTS banner text;
`,
  },
  {
    id: "014_e2e_connections_tos",
    sql: `
CREATE TABLE IF NOT EXISTS user_keys (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  key_id text NOT NULL,
  public_key text NOT NULL,
  backup jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS user_connections (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider text NOT NULL,
  handle text,
  url text,
  visible boolean NOT NULL DEFAULT true,
  verified boolean NOT NULL DEFAULT false,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, provider)
);
ALTER TABLE users ADD COLUMN IF NOT EXISTS tos_accepted_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS tos_version text;
UPDATE users SET username = 'mercury', display_name = 'Mercury', about = 'The official Mercury account. News, tips and help.'
  WHERE username = 'secrets' AND is_bot AND NOT EXISTS (SELECT 1 FROM users WHERE username = 'mercury');
UPDATE docks SET name = 'Mercury HQ', handle = 'mercury-hq', description = 'The official home of Mercury. Meet people, share feedback, hear what is new.'
  WHERE handle = 'secrets-hq' AND NOT EXISTS (SELECT 1 FROM docks WHERE handle = 'mercury-hq');
UPDATE channels SET topic = 'News from the Mercury team' WHERE topic = 'News from the Secrets team'
`,
  },
  {
    id: "015_remove_test_accounts",
    sql: `
UPDATE sessions SET revoked_at = now() WHERE revoked_at IS NULL AND user_id IN (
  SELECT id FROM users WHERE NOT is_bot AND deleted_at IS NULL AND (username LIKE 'e2e\\_%' OR username ~ '^bn[0-9]+$')
);
UPDATE users SET display_name = 'Deleted user', username = 'deleted_' || substr(id::text,1,8), password_hash = '!',
  email = NULL, email_verified_at = NULL, avatar_url = NULL, banner = NULL, about = '', status = NULL, supabase_id = NULL, deleted_at = now()
  WHERE NOT is_bot AND deleted_at IS NULL AND (username LIKE 'e2e\\_%' OR username ~ '^bn[0-9]+$')
`,
  },
  {
    id: "016_mercury_brand",
    sql: `
UPDATE users SET avatar_url = 'https://secretsgg.vercel.app/brand/logo-mark.png', banner = 'preset:orbit', accent = '#6a4cf0'
  WHERE is_bot AND username = 'mercury';
UPDATE docks SET icon_url = 'https://secretsgg.vercel.app/brand/logo-mark.png' WHERE handle = 'mercury-hq' AND icon_url IS NULL;
`,
  },
  {
    id: "017_remove_test_accounts_again",
    sql: `
UPDATE sessions SET revoked_at = now() WHERE revoked_at IS NULL AND user_id IN (
  SELECT id FROM users WHERE NOT is_bot AND deleted_at IS NULL AND (username LIKE 'e2e\\_%' OR username ~ '^bn[0-9]+$')
);
UPDATE users SET display_name = 'Deleted user', username = 'deleted_' || substr(id::text,1,8), password_hash = '!',
  email = NULL, email_verified_at = NULL, avatar_url = NULL, banner = NULL, about = '', status = NULL, supabase_id = NULL, deleted_at = now()
  WHERE NOT is_bot AND deleted_at IS NULL AND (username LIKE 'e2e\\_%' OR username ~ '^bn[0-9]+$')
`,
  },
  {
    id: "018_ai_pending",
    sql: `
CREATE TABLE IF NOT EXISTS ai_pending (
  run_id text NOT NULL,
  call_id text NOT NULL,
  user_id uuid NOT NULL,
  kind text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, call_id, kind)
);
CREATE INDEX IF NOT EXISTS ai_pending_created_idx ON ai_pending (created_at)
`,
  },
  {
    id: "019_native_apps",
    sql: `
CREATE TABLE IF NOT EXISTS push_tokens (
  token text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id text,
  platform text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS push_tokens_user_idx ON push_tokens (user_id);
CREATE TABLE IF NOT EXISTS chat_prefs (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  mode text NOT NULL DEFAULT 'all',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, conversation_id)
);
CREATE TABLE IF NOT EXISTS user_blocks (
  blocker_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id)
);
CREATE INDEX IF NOT EXISTS user_blocks_blocked_idx ON user_blocks (blocked_id);
CREATE TABLE IF NOT EXISTS reports (
  id uuid PRIMARY KEY,
  reporter_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_kind text NOT NULL,
  target_id text NOT NULL,
  reason text NOT NULL,
  details text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'open',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS bug_reports (
  id uuid PRIMARY KEY,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  description text NOT NULL,
  app_version text,
  platform text,
  os_version text,
  device text,
  log text NOT NULL DEFAULT '',
  screenshot_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS attachments_owner_created_idx ON attachments (owner_id, created_at)
`,
  },
];

export async function migrate(db: Db, log: (m: string) => void): Promise<void> {
  await db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  await db.tx(async (q) => {
    // Guard against concurrent boots on shared Postgres (released at COMMIT).
    if (db.kind === "postgres") await q.query("SELECT pg_advisory_xact_lock(717001)");
    const done = new Set((await q.query<{ id: string }>("SELECT id FROM schema_migrations")).map((r) => r.id));
    for (const m of migrations) {
      if (done.has(m.id)) continue;
      for (const stmt of splitSql(m.sql)) await q.query(stmt);
      await q.query("INSERT INTO schema_migrations (id) VALUES ($1)", [m.id]);
      log(`migration applied: ${m.id}`);
    }
  });
}

function splitSql(sql: string): string[] {
  return sql
    .split(/;\s*\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * On Supabase, every table in public gets row level security with no policies, so the anon and
 * authenticated roles see nothing through PostgREST. The API connects as the owner and bypasses it.
 */
export async function lockTablesForSupabase(db: Db, log: (m: string) => void): Promise<void> {
  if (db.kind !== "postgres") return;
  const rows = await db.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND NOT rowsecurity`,
  );
  for (const r of rows) await db.exec(`ALTER TABLE public."${r.tablename.replace(/"/g, '""')}" ENABLE ROW LEVEL SECURITY`);
  if (rows.length) log(`supabase: row level security on for ${rows.length} tables`);
}
