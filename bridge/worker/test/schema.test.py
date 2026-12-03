import sqlite3
from pathlib import Path

schema = Path(__file__).parents[1].joinpath("schema.sql").read_text(encoding="utf-8")
conn = sqlite3.connect(":memory:")
conn.executescript(schema)

insert = """
INSERT INTO tasks (project, task_id, agent_id, bot_id, origin, state, current_event_id, updated_at)
VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
ON CONFLICT(project, task_id) DO UPDATE SET
  agent_id = COALESCE(excluded.agent_id, tasks.agent_id),
  origin = excluded.origin,
  state = excluded.state,
  current_event_id = NULL,
  updated_at = excluded.updated_at
WHERE tasks.bot_id = excluded.bot_id
"""

conn.execute(insert, ("p1", "T1", "a1", "bot-a", "user", "RUNNING", 1))
conn.execute(insert, ("p2", "T1", "a2", "bot-b", "user", "RUNNING", 2))
assert conn.execute("SELECT COUNT(*) FROM tasks").fetchone()[0] == 2, "same task_id must be allowed across projects"

before = conn.execute("SELECT agent_id, bot_id FROM tasks WHERE project='p1' AND task_id='T1'").fetchone()
cur = conn.execute(insert, ("p1", "T1", "evil", "other-bot", "user", "RUNNING", 3))
after = conn.execute("SELECT agent_id, bot_id FROM tasks WHERE project='p1' AND task_id='T1'").fetchone()
assert cur.rowcount == 0, "different bot must not update an owned task"
assert before == after, "failed ownership check must not mutate the task"

print("schema correlation checks ok")
