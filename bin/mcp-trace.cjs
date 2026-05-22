#!/usr/bin/env node
'use strict';

// mcp-trace — stdio MITM proxy for MCP servers.
// CLI entry point. Dispatches subcommands; no build step.

const path = require('node:path');
const fs = require('node:fs');

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));

const HELP = `mcp-trace v${pkg.version}

Stdio MITM proxy that logs JSON-RPC traffic between an MCP client (like
Claude Code) and an MCP server to a local SQLite file. Privacy by default:
bodies are NOT logged unless --capture-body is passed AND confirmed.

Usage:
  mcp-trace proxy <name> [options] -- <command> [args...]
      Spawn <command> [args...] as the real MCP server; forward stdio
      between the parent and child. Tag events with <name>.

      --db <path>          SQLite path (default: ~/.mcp-trace/traces.db)
      --capture-body       Log full request/response bodies. Requires
                           MCP_TRACE_CAPTURE_BODY_CONFIRMED=1 or an
                           interactive y/N prompt on stderr.
      --redact <regex>     Regex applied to body text before insert.
                           Repeatable.
      --silent             Suppress stderr setup chatter.

  mcp-trace stats [name] [options]
      Per-server summary table. Without [name]: all servers.
      --since <duration>   Default 7d. Accepts e.g. "1h", "24h", "7d".
      --json               JSON output

  mcp-trace tools [name] [options]
      Per-tool stats: count, p50/p95, error rate, last_seen.
      --since <duration>   Default 7d.
      --json               JSON output

  mcp-trace tokens [name] [options]
      Heuristic token-cost estimate (~350 tokens/tool advertised).
      The real cost is only observable inside Claude Code itself;
      this is a "you're probably leaving N tokens on the table"
      estimate, not an accounting tool.
      --since <duration>   Default 7d.
      --json               JSON output

  mcp-trace --help
  mcp-trace --version
`;

function die(msg, code = 2) {
  process.stderr.write(`mcp-trace: ${msg}\n`);
  process.exit(code);
}

// Split argv at the first "--" separator. Returns [before, after].
function splitDashDash(argv) {
  const i = argv.indexOf('--');
  if (i === -1) return [argv, []];
  return [argv.slice(0, i), argv.slice(i + 1)];
}

// Tiny opt parser: --flag, --key value, --key=value. Repeatable opts
// listed in `multi`. Anything not consumed comes back as `positional`.
function parseOpts(args, schema) {
  const out = { positional: [] };
  for (const k of Object.keys(schema.bool || {})) out[k] = false;
  for (const k of Object.keys(schema.value || {})) out[k] = schema.value[k];
  for (const k of schema.multi || []) out[k] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      let key = a.slice(2);
      let val = null;
      const eq = key.indexOf('=');
      if (eq !== -1) {
        val = key.slice(eq + 1);
        key = key.slice(0, eq);
      }
      if (schema.bool && key in schema.bool) {
        out[key] = true;
        continue;
      }
      if (schema.value && key in schema.value) {
        if (val === null) {
          val = args[++i];
          if (val === undefined) die(`--${key} requires a value`);
        }
        out[key] = val;
        continue;
      }
      if (schema.multi && schema.multi.includes(key)) {
        if (val === null) {
          val = args[++i];
          if (val === undefined) die(`--${key} requires a value`);
        }
        out[key].push(val);
        continue;
      }
      die(`unknown option: --${key}`);
    }
    out.positional.push(a);
  }
  return out;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') {
    process.stdout.write(HELP);
    process.exit(0);
  }
  if (argv[0] === '--version' || argv[0] === '-v') {
    process.stdout.write(`${pkg.version}\n`);
    process.exit(0);
  }

  const sub = argv[0];
  const rest = argv.slice(1);

  if (sub === 'proxy') {
    const [before, after] = splitDashDash(rest);
    const opts = parseOpts(before, {
      bool: { 'capture-body': false, silent: false },
      value: { db: null },
      multi: ['redact'],
    });
    const name = opts.positional[0];
    if (!name) die('proxy: <name> is required');
    if (after.length === 0) die('proxy: expected `-- <command> [args...]` after options');
    const [command, ...cmdArgs] = after;

    const { runProxy } = require('../src/proxy.cjs');
    const { defaultDbPath } = require('../src/store.cjs');
    const code = await runProxy({
      name,
      command,
      args: cmdArgs,
      dbPath: opts.db || defaultDbPath(),
      captureBody: opts['capture-body'],
      redact: opts.redact,
      silent: opts.silent,
    });
    process.exit(code);
  }

  if (sub === 'stats' || sub === 'tools' || sub === 'tokens') {
    const opts = parseOpts(rest, {
      bool: { json: false },
      value: { since: '7d', db: null },
    });
    const name = opts.positional[0] || null;
    const {
      parseDuration,
      serverStats,
      toolStats,
      tokenStats,
      formatServerTable,
      formatToolTable,
      formatTokenTable,
    } = require('../src/stats.cjs');
    const { defaultDbPath } = require('../src/store.cjs');
    let sinceMs;
    try {
      sinceMs = parseDuration(opts.since);
    } catch (e) {
      die(e.message);
    }
    const dbPath = opts.db || defaultDbPath();
    if (!fs.existsSync(dbPath)) {
      if (opts.json) process.stdout.write('[]\n');
      else process.stdout.write(`mcp-trace: no DB at ${dbPath} yet (run \`mcp-trace proxy ...\` first)\n`);
      process.exit(0);
    }
    if (sub === 'stats') {
      const rows = serverStats({ dbPath, name, sinceMs });
      process.stdout.write(opts.json ? JSON.stringify(rows, null, 2) + '\n' : formatServerTable(rows));
    } else if (sub === 'tools') {
      const rows = toolStats({ dbPath, name, sinceMs });
      process.stdout.write(opts.json ? JSON.stringify(rows, null, 2) + '\n' : formatToolTable(rows));
    } else {
      const rows = tokenStats({ dbPath, name, sinceMs });
      process.stdout.write(opts.json ? JSON.stringify(rows, null, 2) + '\n' : formatTokenTable(rows));
    }
    process.exit(0);
  }

  die(`unknown subcommand: ${sub}\n\n${HELP}`);
}

main().catch((e) => {
  process.stderr.write(`mcp-trace: ${e.stack || e.message}\n`);
  process.exit(1);
});
