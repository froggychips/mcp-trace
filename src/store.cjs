'use strict';

// SQLite writer using node:sqlite (Node 22+).
// Schema is small and append-only. WAL-mode so multiple proxy
// processes can write concurrently.
//
// Logging is best-effort. The proxy never blocks the data path
// on a store error — see open()'s `onError` callback.

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

// node:sqlite is experimental in Node 22 and stable-ish in 25.
// Require lazily so a missing module gives a clean error message.
let sqliteMod;
function loadSqlite() {
  if (sqliteMod) return sqliteMod;
  try {
    sqliteMod = require('node:sqlite');
  } catch (e) {
    const msg =
      'node:sqlite is required (Node >=22). On Node 22 you may need ' +
      '--experimental-sqlite. On Node 25+ it is enabled by default.';
    const err = new Error(msg);
    err.cause = e;
    throw err;
  }
  return sqliteMod;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  server_name TEXT NOT NULL,
  direction TEXT NOT NULL,
  kind TEXT NOT NULL,
  method TEXT,
  rpc_id INTEGER,
  tool_name TEXT,
  latency_ms INTEGER,
  error_code INTEGER,
  payload_size_bytes INTEGER NOT NULL,
  body TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_server_ts ON events(server_name, ts);
CREATE INDEX IF NOT EXISTS idx_events_method ON events(method);
CREATE INDEX IF NOT EXISTS idx_events_tool ON events(tool_name);
`;

function defaultDbPath() {
  return path.join(os.homedir(), '.mcp-trace', 'traces.db');
}

function ensureDir(filePath) {
  if (filePath === ':memory:') return;
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

// Open a store. `dbPath` may be a filesystem path or ':memory:'.
// Returns an object with insert(), query helpers, close(), and a
// `dropped` counter that increments on insert failures.
function open(dbPath, { onError } = {}) {
  const { DatabaseSync } = loadSqlite();
  ensureDir(dbPath);
  const db = new DatabaseSync(dbPath);
  // Only enable WAL for file-backed DBs. WAL on :memory: is a no-op
  // but some node:sqlite builds spit a warning, so skip it.
  if (dbPath !== ':memory:') {
    try {
      db.exec('PRAGMA journal_mode=WAL');
      db.exec('PRAGMA synchronous=NORMAL');
    } catch (_) {
      // Non-fatal: a DB on a filesystem that can't WAL still works.
    }
  }
  db.exec(SCHEMA);

  const insertStmt = db.prepare(`
    INSERT INTO events
      (ts, server_name, direction, kind, method, rpc_id, tool_name,
       latency_ms, error_code, payload_size_bytes, body)
    VALUES
      (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const state = { dropped: 0 };

  function insert(ev) {
    try {
      insertStmt.run(
        ev.ts,
        ev.server_name,
        ev.direction,
        ev.kind,
        ev.method ?? null,
        // rpc_id may be a string or number per spec; we coerce numerics
        // and stash non-numeric ids as NULL (still searchable by method).
        typeof ev.rpc_id === 'number' ? ev.rpc_id : null,
        ev.tool_name ?? null,
        ev.latency_ms ?? null,
        ev.error_code ?? null,
        ev.payload_size_bytes | 0,
        ev.body ?? null,
      );
      return true;
    } catch (e) {
      state.dropped++;
      if (onError) {
        try {
          onError(e, state.dropped);
        } catch (_) {
          // Swallow — never crash the data path.
        }
      }
      return false;
    }
  }

  function close() {
    try {
      db.close();
    } catch (_) {
      // ignore
    }
  }

  return {
    db,
    insert,
    close,
    get dropped() {
      return state.dropped;
    },
  };
}

module.exports = { open, defaultDbPath, SCHEMA };
