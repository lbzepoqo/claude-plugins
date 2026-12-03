import { Database } from 'bun:sqlite'
import { mkdirSync } from 'fs'
import { dirname, join } from 'path'
import { homedir } from 'os'

export const SCHEMA_VERSION = 4

export function defaultDbPath(): string {
  if (process.env.SESSION_MEMORY_DB) return process.env.SESSION_MEMORY_DB
  const base = process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
  return join(base, 'session-memory', 'index.sqlite')
}

const DROP_ALL = `
DROP TRIGGER IF EXISTS events_ai;
DROP TRIGGER IF EXISTS events_ad;
DROP TRIGGER IF EXISTS events_au;
DROP TRIGGER IF EXISTS results_ai;
DROP TRIGGER IF EXISTS results_ad;
DROP TRIGGER IF EXISTS results_au;
DROP TABLE IF EXISTS events_fts;
DROP TABLE IF EXISTS results_fts;
DROP TABLE IF EXISTS sessions_fts;
DROP TABLE IF EXISTS events;
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS files;
DROP TABLE IF EXISTS meta;
`

const DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS files (
  path TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  machine TEXT NOT NULL,
  is_subagent INTEGER NOT NULL DEFAULT 0,
  subagent_key TEXT NOT NULL DEFAULT '',
  priority INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL,
  mtime_ms REAL NOT NULL,
  byte_offset INTEGER NOT NULL DEFAULT 0,
  line_count INTEGER NOT NULL DEFAULT 0,
  ends_with_nl INTEGER NOT NULL DEFAULT 1,
  prefix_hash TEXT NOT NULL DEFAULT '',
  indexed_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_files_session ON files(machine, agent, session_id);
CREATE INDEX IF NOT EXISTS idx_files_logical ON files(machine, agent, session_id, is_subagent, subagent_key);

CREATE TABLE IF NOT EXISTS sessions (
  machine TEXT NOT NULL,
  agent TEXT NOT NULL,
  session_id TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  file_path TEXT NOT NULL,
  started_at TEXT NOT NULL DEFAULT '',
  ended_at TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  last_prompt TEXT NOT NULL DEFAULT '',
  relayed INTEGER NOT NULL DEFAULT 0,
  files_touched TEXT NOT NULL DEFAULT '',
  tools_used TEXT NOT NULL DEFAULT '',
  commands_sample TEXT NOT NULL DEFAULT '',
  error_count INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (machine, agent, session_id)
);

CREATE INDEX IF NOT EXISTS idx_sessions_id ON sessions(session_id);
CREATE INDEX IF NOT EXISTS idx_sessions_ended ON sessions(ended_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent);
CREATE INDEX IF NOT EXISTS idx_sessions_machine ON sessions(machine);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  agent TEXT NOT NULL,
  machine TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  file_path TEXT NOT NULL,
  line_no INTEGER NOT NULL,
  ts TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL,
  tool_name TEXT NOT NULL DEFAULT '',
  is_sidechain INTEGER NOT NULL DEFAULT 0,
  relayed INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_session ON events(machine, agent, session_id, line_no);
CREATE INDEX IF NOT EXISTS idx_events_file ON events(file_path);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS idx_events_role ON events(role);
CREATE INDEX IF NOT EXISTS idx_events_session_role ON events(machine, agent, session_id, role);

-- Primary FTS5 index over conversation turns and tool inputs (excludes noisy tool results for <50ms p95 queries)
CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
  text,
  tool_name,
  project,
  content='events',
  content_rowid='id',
  tokenize='porter unicode61'
);

-- Separate FTS5 index for tool results, queried only when includeResults=true or role='result'
CREATE VIRTUAL TABLE IF NOT EXISTS results_fts USING fts5(
  text,
  tool_name,
  project,
  content='events',
  content_rowid='id',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS events_ai AFTER INSERT ON events WHEN new.role != 'result' BEGIN
  INSERT INTO events_fts(rowid, text, tool_name, project)
  VALUES (new.id, new.text, new.tool_name, new.project);
END;

CREATE TRIGGER IF NOT EXISTS events_ad AFTER DELETE ON events WHEN old.role != 'result' BEGIN
  INSERT INTO events_fts(events_fts, rowid, text, tool_name, project)
  VALUES ('delete', old.id, old.text, old.tool_name, old.project);
END;

CREATE TRIGGER IF NOT EXISTS events_au AFTER UPDATE ON events WHEN old.role != 'result' OR new.role != 'result' BEGIN
  INSERT INTO events_fts(events_fts, rowid, text, tool_name, project)
  SELECT 'delete', old.id, old.text, old.tool_name, old.project WHERE old.role != 'result';
  INSERT INTO events_fts(rowid, text, tool_name, project)
  SELECT new.id, new.text, new.tool_name, new.project WHERE new.role != 'result';
END;

CREATE TRIGGER IF NOT EXISTS results_ai AFTER INSERT ON events WHEN new.role = 'result' BEGIN
  INSERT INTO results_fts(rowid, text, tool_name, project)
  VALUES (new.id, new.text, new.tool_name, new.project);
END;

CREATE TRIGGER IF NOT EXISTS results_ad AFTER DELETE ON events WHEN old.role = 'result' BEGIN
  INSERT INTO results_fts(results_fts, rowid, text, tool_name, project)
  VALUES ('delete', old.id, old.text, old.tool_name, old.project);
END;

CREATE TRIGGER IF NOT EXISTS results_au AFTER UPDATE ON events WHEN old.role = 'result' OR new.role = 'result' BEGIN
  INSERT INTO results_fts(results_fts, rowid, text, tool_name, project)
  SELECT 'delete', old.id, old.text, old.tool_name, old.project WHERE old.role = 'result';
  INSERT INTO results_fts(rowid, text, tool_name, project)
  SELECT new.id, new.text, new.tool_name, new.project WHERE new.role = 'result';
END;

CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
  machine UNINDEXED,
  agent UNINDEXED,
  session_id UNINDEXED,
  title,
  last_prompt,
  project,
  files_touched,
  commands_sample,
  tokenize='porter unicode61'
);
`

export function openWriteDb(dbPath = defaultDbPath(), options?: { rebuild?: boolean }): Database {
  if (dbPath !== ':memory:') {
    mkdirSync(dirname(dbPath), { recursive: true })
  }
  const db = new Database(dbPath, { create: true })
  db.run('PRAGMA busy_timeout = 5000')
  db.run('PRAGMA temp_store = MEMORY')
  db.run('PRAGMA cache_size = -64000')
  if (dbPath !== ':memory:') {
    db.run('PRAGMA mmap_size = 268435456')
  }

  const versionRow = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get() as { name: string } | null
  let existingVersion = 0
  if (versionRow) {
    const v = db.query("SELECT value FROM meta WHERE key='schema_version'").get() as { value: string } | null
    existingVersion = v ? Number(v.value) : 0
  }

  if (options?.rebuild || existingVersion !== SCHEMA_VERSION) {
    db.run('PRAGMA journal_mode = WAL')
    db.run('PRAGMA synchronous = NORMAL')
    const resetTx = db.transaction(() => {
      if (versionRow || options?.rebuild) db.run(DROP_ALL)
      db.run(DDL)
      db.run("INSERT INTO events_fts(events_fts, rank) VALUES ('rank', 'bm25(1.0, 0.7, 0.5)')")
      db.run("INSERT INTO results_fts(results_fts, rank) VALUES ('rank', 'bm25(1.0, 0.7, 0.5)')")
      db.run("INSERT INTO sessions_fts(sessions_fts, rank) VALUES ('rank', 'bm25(3.0, 2.0, 1.5, 1.5, 1.0)')")
      db.query("INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION))
    })
    resetTx()
  } else {
    db.run('PRAGMA synchronous = NORMAL')
  }
  return db
}

export function openReadOnlyDb(dbPath = defaultDbPath()): Database {
  const db = new Database(dbPath, { readonly: true })
  db.run('PRAGMA query_only = ON')
  db.run('PRAGMA trusted_schema = OFF')
  db.run('PRAGMA busy_timeout = 3000')
  if (dbPath !== ':memory:') {
    db.run('PRAGMA mmap_size = 268435456')
  }
  return db
}
