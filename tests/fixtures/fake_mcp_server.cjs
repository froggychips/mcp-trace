'use strict';

// A tiny stand-in MCP server for tests. Reads JSON-RPC lines on stdin,
// writes responses on stdout. Supports:
//   - initialize          -> immediate response
//   - tools/list          -> 3-tool list
//   - tools/call slow     -> 50ms delay then result
//   - tools/call boom     -> error response
// Anything else gets a method-not-found error response.
//
// It also emits one server-initiated notification right after start,
// to exercise the notification code path.

const readline = require('node:readline');

const rl = readline.createInterface({ input: process.stdin });

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

// Emit one notification on boot.
send({ jsonrpc: '2.0', method: 'server/ready', params: { stamp: Date.now() } });

rl.on('line', (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (e) {
    // Drop garbage silently; a real server would log to stderr.
    return;
  }
  if (typeof msg.method !== 'string' || !('id' in msg)) return;

  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'fake', version: '0' } } });
    return;
  }
  if (msg.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          { name: 'echo', description: 'echo input' },
          { name: 'slow', description: 'takes 50ms' },
          { name: 'boom', description: 'always errors' },
        ],
      },
    });
    return;
  }
  if (msg.method === 'tools/call') {
    const tool = msg.params && msg.params.name;
    if (tool === 'slow') {
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'slow ok' }] } });
      }, 50);
      return;
    }
    if (tool === 'boom') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'kaboom' } });
      return;
    }
    if (tool === 'echo') {
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'echoed' }] } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `no tool ${tool}` } });
    return;
  }
  send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `no method ${msg.method}` } });
});

rl.on('close', () => {
  process.exit(0);
});
