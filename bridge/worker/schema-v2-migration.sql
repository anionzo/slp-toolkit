-- One-time migration for Event-Bridge deployments created with the v1 schema.
-- Fresh deployments only need schema.sql. Back up/export D1 before running this migration.
-- Apply once: npx wrangler d1 execute slp-bridge --remote --file=./schema-v2-migration.sql

CREATE TABLE tasks_v2 (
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

INSERT INTO tasks_v2 (project, task_id, agent_id, bot_id, origin, state, current_event_id, updated_at)
SELECT
  t.project,
  t.task_id,
  t.agent_id,
  t.bot_id,
  t.origin,
  t.state,
  (
    SELECT e.event_id
    FROM events e
    WHERE e.project = t.project
      AND e.task_id = t.task_id
      AND e.delivery_status IN ('PENDING', 'RETRY_PENDING')
    ORDER BY e.created_at DESC
    LIMIT 1
  ),
  t.updated_at
FROM tasks t;

DROP TABLE tasks;
ALTER TABLE tasks_v2 RENAME TO tasks;

CREATE INDEX IF NOT EXISTS idx_tasks_agent_id ON tasks (agent_id);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks (project);

CREATE TABLE events_v2 (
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

INSERT INTO events_v2 (
  event_id, task_id, agent_id, project, outcome, summary, report_path, origin, bot_id,
  delivery_status, attempts, next_retry_at, claimed_at, last_error, delivered_at, created_at
)
SELECT
  event_id, task_id, agent_id, project, outcome, summary, report_path, origin, bot_id,
  delivery_status, attempts, next_retry_at, NULL, last_error, delivered_at, created_at
FROM events;

DROP TABLE events;
ALTER TABLE events_v2 RENAME TO events;

CREATE INDEX IF NOT EXISTS idx_events_retry ON events (delivery_status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_events_project_task ON events (project, task_id);
