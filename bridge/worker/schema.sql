-- SLP Event-Bridge schema for Cloudflare D1 (SQLite Free Tier)
-- Áp dụng: npx wrangler d1 execute slp-bridge --remote --file=./schema.sql

CREATE TABLE IF NOT EXISTS tasks (
  project TEXT NOT NULL,
  task_id TEXT NOT NULL,
  agent_id TEXT,
  bot_id TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'user',
  state TEXT NOT NULL CHECK (state IN ('REGISTERED', 'RUNNING', 'TURN_ENDED', 'DELIVERED', 'RETRY_PENDING', 'DEAD_LETTER', 'ACKED')),
  current_event_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project, task_id)
);

CREATE INDEX IF NOT EXISTS idx_tasks_agent_id ON tasks (agent_id);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks (project);

CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  project TEXT NOT NULL,
  outcome TEXT NOT NULL,
  summary TEXT NOT NULL,
  report_path TEXT NOT NULL DEFAULT '',
  origin TEXT NOT NULL DEFAULT 'user',
  bot_id TEXT NOT NULL DEFAULT '',
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('PENDING', 'SENDING', 'DELIVERED', 'RETRY_PENDING', 'DEAD_LETTER', 'SKIPPED_LOOP', 'NO_ROUTE')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  claimed_at INTEGER,
  last_error TEXT NOT NULL DEFAULT '',
  delivered_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_retry ON events (delivery_status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_events_project_task ON events (project, task_id);
