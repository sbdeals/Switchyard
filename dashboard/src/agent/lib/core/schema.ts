/**
 * Every table Switchyard keeps for itself, in the order they were added.
 *
 * `PRAGMA user_version` counts how many of these steps a database has had.
 * Never edit a step that has been released: add a new one at the end.
 */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE settings (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  -- Encrypted with a key that is not in this file (see vault.ts).
  CREATE TABLE secrets (
    name       TEXT PRIMARY KEY,
    sealed     TEXT NOT NULL,
    hint       TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  -- Who did what, when, and how it ended.
  CREATE TABLE activity (
    id          TEXT PRIMARY KEY,
    at          INTEGER NOT NULL,
    actor_kind  TEXT NOT NULL,
    actor_name  TEXT NOT NULL,
    action      TEXT NOT NULL,
    title       TEXT NOT NULL,
    detail      TEXT NOT NULL DEFAULT '',
    target_kind TEXT,
    target_id   TEXT,
    target_name TEXT,
    project     TEXT,
    result      TEXT NOT NULL,
    error       TEXT,
    ms          INTEGER,
    conversation_id TEXT,
    approval_id TEXT
  ) STRICT;
  CREATE INDEX activity_at ON activity (at DESC);
  CREATE INDEX activity_target ON activity (target_id, at DESC);
  CREATE INDEX activity_conversation ON activity (conversation_id, at);

  -- Things an assistant wants to do that wait for the owner's OK.
  CREATE TABLE approvals (
    id          TEXT PRIMARY KEY,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    status      TEXT NOT NULL,
    actor_kind  TEXT NOT NULL,
    actor_name  TEXT NOT NULL,
    actor_key   TEXT,
    conversation_id TEXT,
    tool        TEXT NOT NULL,
    input       TEXT NOT NULL,
    plan        TEXT NOT NULL,
    -- What the plan was made from, as a hash: if it changed, the OK no longer counts.
    stamp       TEXT NOT NULL DEFAULT '',
    decided_at  INTEGER,
    decided_by  TEXT,
    result      TEXT
  ) STRICT;
  CREATE INDEX approvals_status ON approvals (status, created_at DESC);

  CREATE TABLE conversations (
    id         TEXT PRIMARY KEY,
    title      TEXT NOT NULL,
    source     TEXT NOT NULL,
    engine_ref TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    archived   INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX conversations_updated ON conversations (archived, updated_at DESC);

  CREATE TABLE messages (
    id              TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    role            TEXT NOT NULL,
    content         TEXT NOT NULL,
    steps           TEXT NOT NULL DEFAULT '[]',
    status          TEXT NOT NULL,
    model           TEXT,
    meta            TEXT NOT NULL DEFAULT '{}',
    created_at      INTEGER NOT NULL,
    finished_at     INTEGER
  ) STRICT;
  CREATE INDEX messages_conversation ON messages (conversation_id, created_at);

  -- Other assistants the owner let in (Claude Code, Codex, ...). Only a hash of the key is kept.
  CREATE TABLE agent_keys (
    id           TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    kind         TEXT NOT NULL,
    hash         TEXT NOT NULL UNIQUE,
    hint         TEXT NOT NULL,
    access       TEXT NOT NULL,
    -- JSON: "all", or the ids of the projects it may work in.
    projects     TEXT NOT NULL DEFAULT '"all"',
    created_at   INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at   INTEGER
  ) STRICT;

  CREATE TABLE model_usage (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    at            INTEGER NOT NULL,
    brain         TEXT NOT NULL,
    model         TEXT NOT NULL,
    local         INTEGER NOT NULL,
    input_tokens  INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cost_micros   INTEGER,
    ms            INTEGER NOT NULL DEFAULT 0,
    ok            INTEGER NOT NULL DEFAULT 1
  ) STRICT;
  CREATE INDEX model_usage_at ON model_usage (at DESC);

  -- Sites the assistant's computer asked for, allowed or not.
  CREATE TABLE web_visits (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    at      INTEGER NOT NULL,
    host    TEXT NOT NULL,
    port    INTEGER NOT NULL,
    allowed INTEGER NOT NULL,
    reason  TEXT NOT NULL DEFAULT ''
  ) STRICT;
  CREATE INDEX web_visits_at ON web_visits (at DESC);
  -- After a restart the door tells everything it remembers once more.
  CREATE UNIQUE INDEX web_visits_once ON web_visits (at, host, port);

  -- Something is wrong with an app or this computer.
  CREATE TABLE incidents (
    id          TEXT PRIMARY KEY,
    kind        TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    state       TEXT NOT NULL,
    title       TEXT NOT NULL,
    detail      TEXT NOT NULL DEFAULT '',
    target_kind TEXT,
    target_id   TEXT,
    target_name TEXT,
    opened_at   INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    closed_at   INTEGER,
    conversation_id TEXT
  ) STRICT;
  CREATE INDEX incidents_state ON incidents (state, opened_at DESC);
  CREATE UNIQUE INDEX incidents_open ON incidents (fingerprint) WHERE closed_at IS NULL;

  CREATE TABLE backups (
    id          TEXT PRIMARY KEY,
    started_at  INTEGER NOT NULL,
    finished_at INTEGER,
    status      TEXT NOT NULL,
    reason      TEXT NOT NULL,
    folder      TEXT NOT NULL,
    bytes       INTEGER NOT NULL DEFAULT 0,
    parts       TEXT NOT NULL DEFAULT '[]',
    error       TEXT,
    tested_at   INTEGER,
    test_ok     INTEGER,
    test_detail TEXT
  ) STRICT;
  CREATE INDEX backups_started ON backups (started_at DESC);

  CREATE TABLE kits (
    id           TEXT PRIMARY KEY,
    state        TEXT NOT NULL,
    project_id   TEXT,
    details      TEXT NOT NULL DEFAULT '{}',
    installed_at INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
  ) STRICT;

  -- What the assistant does by itself, and when.
  CREATE TABLE schedules (
    id              TEXT PRIMARY KEY,
    title           TEXT NOT NULL,
    prompt          TEXT NOT NULL,
    -- JSON, see assistant/when.ts
    rule            TEXT NOT NULL,
    is_on           INTEGER NOT NULL DEFAULT 1,
    next_at         INTEGER,
    last_at         INTEGER,
    conversation_id TEXT,
    created_at      INTEGER NOT NULL
  ) STRICT;

  -- Earlier versions of the pages that an assistant put online, to go back to.
  CREATE TABLE page_versions (
    app_id     TEXT NOT NULL,
    files      TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX page_versions_app ON page_versions (app_id, created_at DESC);

  -- Jobs that Claude Code and Codex did in the assistant's computer. "session" is
  -- the name of their conversation, to go on with it in the same folder.
  CREATE TABLE coder_jobs (
    id              TEXT PRIMARY KEY,
    coder           TEXT NOT NULL,
    folder          TEXT NOT NULL,
    session         TEXT,
    conversation_id TEXT,
    started_at      INTEGER NOT NULL,
    finished_at     INTEGER
  ) STRICT;
  `,
  `
  -- One person, one app, or only what failed: newest first without reading everything.
  CREATE INDEX activity_who ON activity (actor_kind, actor_name, id);
  CREATE INDEX activity_app ON activity (target_id, id);
  CREATE INDEX activity_failed ON activity (id) WHERE result = 'failed';
  DROP INDEX activity_target;

  -- Every time an app was put online, so that each one in Dokploy's list is told
  -- once: as something Switchyard started (called_at), or as somebody else's.
  CREATE TABLE deployments (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    service_id TEXT NOT NULL,
    called_at  INTEGER,
    -- What Dokploy calls it until it is over.
    title      TEXT,
    -- The line in the activity list that says how it ended. Null: another line tells it.
    entry_id   TEXT,
    -- Null: its turn has not come yet.
    dokploy_id TEXT UNIQUE,
    over       INTEGER NOT NULL DEFAULT 0
  ) STRICT;
  CREATE INDEX deployments_open ON deployments (id) WHERE over = 0;
  `,
  `
  -- What the assistant's engine calls our conversations. One of ours can have had several
  -- there. Without a conversation: deleted here, and the engine has to forget it, too.
  CREATE TABLE engine_sessions (
    ref             TEXT PRIMARY KEY,
    conversation_id TEXT REFERENCES conversations(id) ON DELETE SET NULL,
    -- When it did. The gaps in its files are only cleaned at its next start.
    forgotten_at    INTEGER
  ) STRICT;
  CREATE INDEX engine_sessions_conversation ON engine_sessions (conversation_id);
  INSERT OR IGNORE INTO engine_sessions (ref, conversation_id) SELECT engine_ref, id FROM conversations WHERE engine_ref IS NOT NULL;
  `,
];
