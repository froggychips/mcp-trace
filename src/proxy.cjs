'use strict';

// Stdio MITM proxy.
//
// Spawns the real MCP server as a child process and shuttles bytes
// between our parent (Claude Code) and the child (server):
//
//   parent stdin  -> child stdin   (client → server, "c2s")
//   child stdout  -> parent stdout (server → client, "s2c")
//
// While bytes flow through, we line-buffer copies in our own sniffer,
// parse JSON-RPC, correlate request/response pairs, and write metadata
// to a SQLite store. The forwarding path is NEVER blocked by logging.

const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { LineSplitter, parseFrame, Correlator } = require('./jsonrpc.cjs');
const { open, defaultDbPath } = require('./store.cjs');

// Prompt the user on stderr (Y/N). Returns a promise resolving to bool.
function confirmOnStderr(question) {
  return new Promise((resolve) => {
    // Only meaningful when stderr is a TTY AND we have stdin available
    // for input. Inside MCP child wrapping we usually don't, so the
    // env-var path is the practical one.
    if (!process.stderr.isTTY || !process.stdin.isTTY) {
      resolve(false);
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question(question, (ans) => {
      rl.close();
      resolve(/^y(es)?$/i.test(ans.trim()));
    });
  });
}

// Compile --redact regexes once. Applied to body text before insert.
function compileRedactors(patterns) {
  return (patterns || []).map((p) => new RegExp(p, 'g'));
}
function applyRedaction(text, redactors) {
  if (!text || redactors.length === 0) return text;
  let out = text;
  for (const r of redactors) out = out.replace(r, '[REDACTED]');
  return out;
}

// Main entry. Returns a Promise resolving to the child's exit code.
async function runProxy(opts) {
  const {
    name,
    command,
    args = [],
    dbPath = defaultDbPath(),
    captureBody = false,
    captureBodyConfirmed = false,
    redact = [],
    silent = false,
    // For tests: inject a custom spawn and stdio streams.
    _spawn = spawn,
    _stdin = process.stdin,
    _stdout = process.stdout,
    _stderr = process.stderr,
    _now = () => Date.now(),
  } = opts;

  if (!name) throw new Error('proxy: <name> is required');
  if (!command) throw new Error('proxy: <command> is required');

  // Gate body capture behind an explicit confirmation.
  let bodyOk = false;
  if (captureBody) {
    if (captureBodyConfirmed || process.env.MCP_TRACE_CAPTURE_BODY_CONFIRMED === '1') {
      bodyOk = true;
    } else {
      bodyOk = await confirmOnStderr(
        'mcp-trace: --capture-body will write request/response payloads to disk. ' +
          'Set MCP_TRACE_CAPTURE_BODY_CONFIRMED=1 to skip this prompt. Continue? [y/N] ',
      );
      if (!bodyOk) {
        if (!silent) {
          _stderr.write(
            'mcp-trace: --capture-body NOT confirmed; running with metadata-only logging.\n',
          );
        }
      }
    }
  }

  const redactors = compileRedactors(redact);

  // Open the store. Logging errors are best-effort; we just count drops.
  let store;
  try {
    store = open(dbPath, {
      onError: (err, dropped) => {
        if (!silent) {
          _stderr.write(`mcp-trace: store insert failed (${dropped} dropped): ${err.message}\n`);
        }
      },
    });
  } catch (e) {
    // If we can't even open the DB, we still proxy. We just don't log.
    if (!silent) _stderr.write(`mcp-trace: store open failed: ${e.message}; continuing without logging\n`);
    store = { insert: () => false, close: () => {}, dropped: 0 };
  }

  if (!silent) {
    _stderr.write(
      `mcp-trace: proxying ${name} -> ${command} ${args.join(' ')} (db=${dbPath}, capture_body=${bodyOk})\n`,
    );
  }

  const correlator = new Correlator({ now: _now });

  // Spawn the child. Child stderr passes through to our stderr.
  const child = _spawn(command, args, {
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  // Common: log a frame for a given direction.
  // `chunkBytes` is the byte length of the raw line (for payload_size_bytes).
  function recordFrame(direction, frame, chunkBytes) {
    const ts = _now();
    let ev;
    if (frame.kind === 'parse_error') {
      ev = {
        ts,
        server_name: name,
        direction,
        kind: 'parse_error',
        payload_size_bytes: chunkBytes,
        body: bodyOk ? applyRedaction(frame.raw, redactors) : null,
      };
      store.insert(ev);
      return;
    }
    if (frame.kind === 'request' && direction === 'c2s') {
      correlator.registerRequest(name, frame);
      ev = {
        ts,
        server_name: name,
        direction,
        kind: 'request',
        method: frame.method,
        rpc_id: typeof frame.id === 'number' ? frame.id : null,
        tool_name:
          frame.method === 'tools/call' && frame.params && typeof frame.params.name === 'string'
            ? frame.params.name
            : null,
        payload_size_bytes: chunkBytes,
        body: bodyOk ? applyRedaction(frame.raw, redactors) : null,
      };
      store.insert(ev);
      return;
    }
    if (frame.kind === 'response' && direction === 's2c') {
      const match = correlator.matchResponse(name, frame);
      ev = {
        ts,
        server_name: name,
        direction,
        kind: 'response',
        method: match ? match.method : null,
        rpc_id: typeof frame.id === 'number' ? frame.id : null,
        tool_name: match ? match.tool_name : null,
        latency_ms: match ? match.latency_ms : null,
        error_code: frame.error_code ?? null,
        payload_size_bytes: chunkBytes,
        body: bodyOk ? applyRedaction(frame.raw, redactors) : null,
      };
      store.insert(ev);
      return;
    }
    if (frame.kind === 'notification') {
      ev = {
        ts,
        server_name: name,
        direction,
        kind: 'notification',
        method: frame.method,
        payload_size_bytes: chunkBytes,
        body: bodyOk ? applyRedaction(frame.raw, redactors) : null,
      };
      store.insert(ev);
      return;
    }
    // Anything else (e.g. response on c2s, request on s2c) — store as-is.
    ev = {
      ts,
      server_name: name,
      direction,
      kind: frame.kind,
      method: frame.method ?? null,
      rpc_id: typeof frame.id === 'number' ? frame.id : null,
      payload_size_bytes: chunkBytes,
      body: bodyOk ? applyRedaction(frame.raw, redactors) : null,
    };
    store.insert(ev);
  }

  // Sniff one direction: copy bytes to dst, AND tee into a line splitter
  // so we can parse JSON-RPC frames on whole-line boundaries without
  // ever interfering with the byte-for-byte forwarding.
  function tee(src, dst, direction) {
    const splitter = new LineSplitter();
    src.on('data', (chunk) => {
      // Forward immediately, never await.
      try {
        dst.write(chunk);
      } catch (_) {
        // dst may have closed early; nothing we can do.
      }
      let lines;
      try {
        lines = splitter.push(chunk);
      } catch (e) {
        if (!silent) _stderr.write(`mcp-trace: splitter error: ${e.message}\n`);
        return;
      }
      for (const line of lines) {
        const bytes = Buffer.byteLength(line, 'utf8');
        let frame;
        try {
          frame = parseFrame(line);
        } catch (e) {
          frame = { kind: 'parse_error', raw: line, reason: e.message };
        }
        try {
          recordFrame(direction, frame, bytes);
        } catch (e) {
          if (!silent) _stderr.write(`mcp-trace: record error: ${e.message}\n`);
        }
      }
    });
    src.on('end', () => {
      // Flush any trailing partial line as a parse_error (we never saw \n).
      const rest = splitter.flush();
      for (const line of rest) {
        try {
          recordFrame(direction, { kind: 'parse_error', raw: line, reason: 'no newline at EOF' }, Buffer.byteLength(line, 'utf8'));
        } catch (_) {
          // ignore
        }
      }
      try {
        dst.end();
      } catch (_) {
        // ignore
      }
    });
    src.on('error', (e) => {
      if (!silent) _stderr.write(`mcp-trace: ${direction} src error: ${e.message}\n`);
    });
  }

  tee(_stdin, child.stdin, 'c2s');
  tee(child.stdout, _stdout, 's2c');

  // Resolve when the child exits. Propagate its exit code.
  return await new Promise((resolve) => {
    child.on('exit', (code, signal) => {
      if (!silent && store.dropped > 0) {
        _stderr.write(`mcp-trace: dropped ${store.dropped} events due to store errors\n`);
      }
      try {
        store.close();
      } catch (_) {
        // ignore
      }
      if (signal) {
        resolve(128 + 1); // best-effort exit code on signal
      } else {
        resolve(code ?? 0);
      }
    });
    child.on('error', (e) => {
      if (!silent) _stderr.write(`mcp-trace: child spawn error: ${e.message}\n`);
      try {
        store.close();
      } catch (_) {
        // ignore
      }
      resolve(127);
    });
  });
}

module.exports = { runProxy };
