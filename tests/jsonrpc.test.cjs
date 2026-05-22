'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { LineSplitter, parseFrame, Correlator } = require('../src/jsonrpc.cjs');

test('LineSplitter splits complete lines', () => {
  const s = new LineSplitter();
  const out = s.push('a\nb\nc\n');
  assert.deepEqual(out, ['a', 'b', 'c']);
});

test('LineSplitter buffers partial frames across chunk boundaries', () => {
  const s = new LineSplitter();
  const a = s.push('{"jso');
  assert.deepEqual(a, []);
  const b = s.push('nrpc":"2.0","id":1,"method":"x"}\n');
  assert.equal(b.length, 1);
  assert.equal(b[0], '{"jsonrpc":"2.0","id":1,"method":"x"}');
});

test('LineSplitter tolerates CRLF', () => {
  const s = new LineSplitter();
  const out = s.push('hello\r\nworld\r\n');
  assert.deepEqual(out, ['hello', 'world']);
});

test('LineSplitter flush returns trailing partial line', () => {
  const s = new LineSplitter();
  s.push('partial');
  assert.deepEqual(s.flush(), ['partial']);
  assert.deepEqual(s.flush(), []);
});

test('parseFrame recognizes a request', () => {
  const f = parseFrame('{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"echo"}}');
  assert.equal(f.kind, 'request');
  assert.equal(f.id, 7);
  assert.equal(f.method, 'tools/call');
  assert.equal(f.params.name, 'echo');
});

test('parseFrame recognizes a notification', () => {
  const f = parseFrame('{"jsonrpc":"2.0","method":"server/ready","params":{}}');
  assert.equal(f.kind, 'notification');
  assert.equal(f.method, 'server/ready');
});

test('parseFrame recognizes a success response', () => {
  const f = parseFrame('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}');
  assert.equal(f.kind, 'response');
  assert.equal(f.id, 1);
  assert.equal(f.error_code, null);
});

test('parseFrame extracts error_code from error response', () => {
  const f = parseFrame('{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"boom"}}');
  assert.equal(f.kind, 'response');
  assert.equal(f.error_code, -32000);
});

test('parseFrame returns parse_error on malformed json', () => {
  const f = parseFrame('{ not json');
  assert.equal(f.kind, 'parse_error');
});

test('parseFrame returns parse_error on non-object', () => {
  const f = parseFrame('"just a string"');
  assert.equal(f.kind, 'parse_error');
});

test('Correlator pairs request and response, computes latency', () => {
  let t = 1000;
  const c = new Correlator({ now: () => t });
  c.registerRequest('s1', { kind: 'request', id: 1, method: 'tools/call', params: { name: 'echo' } });
  t = 1042;
  const m = c.matchResponse('s1', { kind: 'response', id: 1 });
  assert.equal(m.latency_ms, 42);
  assert.equal(m.method, 'tools/call');
  assert.equal(m.tool_name, 'echo');
});

test('Correlator does not pair across server names', () => {
  const c = new Correlator();
  c.registerRequest('s1', { kind: 'request', id: 1, method: 'x' });
  const m = c.matchResponse('s2', { kind: 'response', id: 1 });
  assert.equal(m, null);
});

test('Correlator sweep evicts stale pending requests after TTL', () => {
  let t = 0;
  const c = new Correlator({ ttlMs: 100, now: () => t });
  c.registerRequest('s1', { kind: 'request', id: 1, method: 'x' });
  assert.equal(c.size(), 1);
  t = 200; // past TTL
  // Next register call triggers sweep
  c.registerRequest('s1', { kind: 'request', id: 2, method: 'y' });
  assert.equal(c.size(), 1); // only id=2 survives
  // The original id=1 should no longer match
  const m = c.matchResponse('s1', { kind: 'response', id: 1 });
  assert.equal(m, null);
});
