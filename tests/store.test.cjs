'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { open, SCHEMA } = require('../src/store.cjs');

test('open(:memory:) creates schema and supports inserts', () => {
  const store = open(':memory:');
  const ok = store.insert({
    ts: 1,
    server_name: 'srv',
    direction: 'c2s',
    kind: 'request',
    method: 'tools/call',
    rpc_id: 1,
    tool_name: 'echo',
    payload_size_bytes: 42,
  });
  assert.equal(ok, true);
  const rows = store.db.prepare('SELECT * FROM events').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].method, 'tools/call');
  assert.equal(rows[0].body, null); // no body without --capture-body
  store.close();
});

test('body column stays NULL when caller did not provide a body', () => {
  const store = open(':memory:');
  store.insert({
    ts: 2,
    server_name: 'srv',
    direction: 's2c',
    kind: 'response',
    method: 'tools/call',
    rpc_id: 1,
    tool_name: 'echo',
    latency_ms: 10,
    payload_size_bytes: 50,
  });
  const row = store.db.prepare('SELECT body FROM events').get();
  assert.equal(row.body, null);
  store.close();
});

test('WAL pragma applies on file-backed DB', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-trace-store-'));
  const dbPath = path.join(dir, 'test.db');
  const store = open(dbPath);
  const row = store.db.prepare('PRAGMA journal_mode').get();
  assert.equal(row.journal_mode, 'wal');
  store.close();
  // WAL leaves wal/shm sidecars; clean up.
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
  fs.rmdirSync(dir);
});

test('insert with malformed event does NOT throw (best-effort)', () => {
  const store = open(':memory:');
  // Force a failure by providing a non-numeric for a NOT NULL column.
  // payload_size_bytes is coerced via |0 so this actually succeeds;
  // simulate by closing the DB then inserting.
  store.close();
  const dropped = store.insert({
    ts: 1,
    server_name: 'srv',
    direction: 'c2s',
    kind: 'request',
    method: 'x',
    rpc_id: 1,
    payload_size_bytes: 1,
  });
  assert.equal(dropped, false);
  assert.equal(store.dropped, 1);
});

test('SCHEMA contains required indexes', () => {
  assert.ok(SCHEMA.includes('idx_events_server_ts'));
  assert.ok(SCHEMA.includes('idx_events_method'));
  assert.ok(SCHEMA.includes('idx_events_tool'));
});
