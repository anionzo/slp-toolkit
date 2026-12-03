import sqlite3
from pathlib import Path

V1_SCHEMA = """
CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  agent_id TEXT,
  project TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'user',
  state TEXT NOT NULL CHECK (state IN ('REGISTERED', 'RUNNING', 'TURN_ENDED', 'DELIVERED', 'RETRY_PENDING', 'DEAD_LETTER', 'ACKED')),
  updated_at INTEGER NOT NULL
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
  delivery_status TEXT NOT NULL CHECK (delivery_status IN ('PENDING', 'DELIVERED', 'RETRY_PENDING', 'DEAD_LETTER', 'SKIPPED_LOOP', 'NO_ROUTE')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  last_error TEXT NOT NULL DEFAULT '',
  delivered_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_retry ON events (delivery_status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_events_task_id ON events (task_id);
"""

migration = Path(__file__).parents[1].joinpath("schema-v2-migration.sql").read_text(encoding="utf-8")
assert "BEGIN TRANSACTION" not in migration and "COMMIT" not in migration, "D1 execute manages the migration transaction itself"

conn = sqlite3.connect(":memory:")
conn.executescript(V1_SCHEMA)
conn.execute("INSERT INTO tasks VALUES ('T1','a1','p1','bot','user','RETRY_PENDING',1)")
conn.execute(
    "INSERT INTO events (event_id,task_id,agent_id,project,outcome,summary,report_path,origin,bot_id,delivery_status,attempts,created_at) "
    "VALUES ('e1','T1','a1','p1','completed','x','','user','bot','RETRY_PENDING',1,1)"
)
conn.executescript(migration)

row = conn.execute("SELECT project, task_id, current_event_id FROM tasks").fetchone()
assert row == ("p1", "T1", "e1"), row
assert conn.execute("SELECT claimed_at FROM events WHERE event_id='e1'").fetchone() == (None,)
print("schema migration checks ok")
