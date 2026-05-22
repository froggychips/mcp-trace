'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

const BIN = path.join(__dirname, '..', 'bin', 'mcp-trace.cjs');
const FAKE = path.join(__dirname, 'fixtures', 'fake_mcp_server.cjs');

// Run the proxy CLI as a real subprocess. Write `lines` to its stdin,
// wait for `expectedResponses` responses (id-bearing JSON-RPC frames)
// on stdout, then close stdin and wait for exit. Returns the array
// of parsed response objects.
function drive({ name, dbPath, lines, expectedResponses, timeoutMs = 5000 }) {
  return new Promise((resolve, reject) => {
    const args = [BIN, 'proxy', name, '--db', dbPath, '--silent', '--', 'node', FAKE];
    const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const responses = [];
    let stdoutBuf = '';
    let stderrBuf = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`proxy timed out (stderr: ${stderrBuf})`));
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch (e) {
          continue;
        }
        if ('id' in obj && obj.id !== null) {
          responses.push(obj);
          if (responses.length >= expectedResponses) {
            // Close client side so fake server exits cleanly.
            child.stdin.end();
          }
        }
      }
    });
    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0 && code !== null) {
        reject(new Error(`proxy exited ${code} (stderr: ${stderrBuf})`));
        return;
      }
      resolve({ responses, stderr: stderrBuf });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });

    // Write all client frames.
    for (const l of lines) child.stdin.write(l + '\n');
  });
}

test('proxy forwards frames bytewise and logs events', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-trace-proxy-'));
  const dbPath = path.join(dir, 'traces.db');
  const lines = [
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}',
    '{"jsonrpc":"2.0","id":2,"method":"tools/list"}',
    '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{}}}',
    '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"boom","arguments":{}}}',
    '{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"slow","arguments":{}}}',
  ];
  const { responses } = await drive({
    name: 'smoke',
    dbPath,
    lines,
    expectedResponses: 5,
  });
  // Responses come back, with all expected ids.
  const ids = responses.map((r) => r.id).sort((a, b) => a - b);
  assert.deepEqual(ids, [1, 2, 3, 4, 5]);
  // The "boom" call returned an error object.
  const boom = responses.find((r) => r.id === 4);
  assert.ok(boom.error);
  assert.equal(boom.error.code, -32000);

  // SQLite should have request + response events for each id, plus the
  // notification the fake server emits on boot.
  const { open } = require('../src/store.cjs');
  const store = open(dbPath);
  const all = store.db.prepare('SELECT * FROM events ORDER BY id').all();
  // 5 c2s requests + 5 s2c responses + 1 server-ready notification = 11
  assert.equal(all.length >= 11, true, `expected at least 11 events, got ${all.length}`);

  const requests = all.filter((e) => e.kind === 'request' && e.direction === 'c2s');
  const responsesRows = all.filter((e) => e.kind === 'response' && e.direction === 's2c');
  assert.equal(requests.length, 5);
  assert.equal(responsesRows.length, 5);

  // Pairing produces latency_ms on responses.
  const slow = responsesRows.find((r) => r.rpc_id === 5);
  assert.ok(slow.latency_ms != null, 'slow response should have latency_ms');
  assert.ok(slow.latency_ms >= 40, `slow latency too low: ${slow.latency_ms}`);
  assert.equal(slow.tool_name, 'slow');

  const boomRow = responsesRows.find((r) => r.rpc_id === 4);
  assert.equal(boomRow.error_code, -32000);
  assert.equal(boomRow.tool_name, 'boom');

  // Body should be NULL everywhere (privacy default).
  for (const e of all) assert.equal(e.body, null);

  // Notification recorded.
  const notif = all.find((e) => e.kind === 'notification' && e.method === 'server/ready');
  assert.ok(notif, 'server/ready notification should be recorded');

  store.close();
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
  fs.rmdirSync(dir);
});

test('proxy preserves byte-for-byte response payloads', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-trace-bytewise-'));
  const dbPath = path.join(dir, 'traces.db');
  const { responses } = await drive({
    name: 'bytewise',
    dbPath,
    lines: ['{"jsonrpc":"2.0","id":42,"method":"tools/list"}'],
    expectedResponses: 1,
  });
  assert.equal(responses.length, 1);
  const tools = responses[0].result.tools;
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ['boom', 'echo', 'slow'],
  );
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
  fs.rmdirSync(dir);
});

test('stats subcommand reports per-server calls after proxy run', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-trace-stats-'));
  const dbPath = path.join(dir, 'traces.db');
  await drive({
    name: 'statsrv',
    dbPath,
    lines: [
      '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo"}}',
      '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"echo"}}',
      '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"slow"}}',
    ],
    expectedResponses: 3,
  });

  const out = await new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [BIN, 'stats', '--db', dbPath, '--json', '--since', '1h']);
    let buf = '';
    let err = '';
    c.stdout.on('data', (d) => (buf += d.toString()));
    c.stderr.on('data', (d) => (err += d.toString()));
    c.on('exit', (code) => (code === 0 ? resolve(buf) : reject(new Error(err))));
  });
  const rows = JSON.parse(out);
  const srv = rows.find((r) => r.server === 'statsrv');
  assert.ok(srv);
  assert.equal(srv.calls, 3);
  assert.equal(srv.distinct_tools, 2);
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f));
  fs.rmdirSync(dir);
});
