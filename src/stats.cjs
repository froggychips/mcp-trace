'use strict';

// Read-side query helpers for the stats / tools / tokens subcommands.

const { open, defaultDbPath } = require('./store.cjs');

// Convert "1h", "24h", "7d", "30d", "15m" to milliseconds.
function parseDuration(s) {
  const m = /^(\d+)\s*([smhd])$/.exec(String(s).trim());
  if (!m) throw new Error(`bad --since value: ${s} (try "1h", "24h", "7d")`);
  const n = parseInt(m[1], 10);
  const unit = m[2];
  const mult = unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  return n * mult;
}

// percentile from a sorted ascending array of numbers
function pctile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function openRead(dbPath = defaultDbPath()) {
  return open(dbPath);
}

// Per-server summary: total calls, p50/p95 latency, error count, distinct tools.
function serverStats({ dbPath, name, sinceMs }) {
  const store = openRead(dbPath);
  const since = Date.now() - sinceMs;
  const params = [since];
  let where = 'ts >= ?';
  if (name) {
    where += ' AND server_name = ?';
    params.push(name);
  }
  const rows = store.db
    .prepare(
      `SELECT server_name, kind, method, tool_name, latency_ms, error_code
       FROM events WHERE ${where}`,
    )
    .all(...params);

  const byServer = new Map();
  for (const r of rows) {
    let s = byServer.get(r.server_name);
    if (!s) {
      s = {
        server: r.server_name,
        calls: 0,
        errors: 0,
        latencies: [],
        tools: new Set(),
        methods: new Set(),
      };
      byServer.set(r.server_name, s);
    }
    if (r.kind === 'response') {
      s.calls++;
      if (typeof r.latency_ms === 'number') s.latencies.push(r.latency_ms);
      if (typeof r.error_code === 'number') s.errors++;
      if (r.tool_name) s.tools.add(r.tool_name);
      if (r.method) s.methods.add(r.method);
    }
  }
  const out = [];
  for (const s of byServer.values()) {
    const sorted = s.latencies.slice().sort((a, b) => a - b);
    out.push({
      server: s.server,
      calls: s.calls,
      p50_ms: pctile(sorted, 50),
      p95_ms: pctile(sorted, 95),
      errors: s.errors,
      distinct_tools: s.tools.size,
      distinct_methods: s.methods.size,
    });
  }
  out.sort((a, b) => b.calls - a.calls);
  store.close();
  return out;
}

// Per-tool stats: count, p50/p95, error rate, last_seen.
function toolStats({ dbPath, name, sinceMs }) {
  const store = openRead(dbPath);
  const since = Date.now() - sinceMs;
  const params = [since];
  let where = 'ts >= ? AND kind = ? AND tool_name IS NOT NULL';
  params.push('response');
  if (name) {
    where += ' AND server_name = ?';
    params.push(name);
  }
  const rows = store.db
    .prepare(
      `SELECT server_name, tool_name, latency_ms, error_code, ts
       FROM events WHERE ${where}`,
    )
    .all(...params);

  const byTool = new Map();
  for (const r of rows) {
    const k = `${r.server_name}\t${r.tool_name}`;
    let t = byTool.get(k);
    if (!t) {
      t = {
        server: r.server_name,
        tool: r.tool_name,
        calls: 0,
        errors: 0,
        latencies: [],
        last_seen: 0,
      };
      byTool.set(k, t);
    }
    t.calls++;
    if (typeof r.latency_ms === 'number') t.latencies.push(r.latency_ms);
    if (typeof r.error_code === 'number') t.errors++;
    if (r.ts > t.last_seen) t.last_seen = r.ts;
  }
  const out = [];
  for (const t of byTool.values()) {
    const sorted = t.latencies.slice().sort((a, b) => a - b);
    out.push({
      server: t.server,
      tool: t.tool,
      calls: t.calls,
      p50_ms: pctile(sorted, 50),
      p95_ms: pctile(sorted, 95),
      errors: t.errors,
      error_rate: t.calls > 0 ? t.errors / t.calls : 0,
      last_seen_ms: t.last_seen,
    });
  }
  out.sort((a, b) => b.calls - a.calls);
  store.close();
  return out;
}

// Token estimate. We don't peek into bodies (privacy default), so we
// approximate "tools advertised" by counting how many distinct tools
// have ever been seen called for this server. This is a lower bound.
// A more accurate count would parse a captured tools/list response body,
// but that requires --capture-body.
//
// HEURISTIC: 350 tokens per tool in the system prompt.
const TOKENS_PER_TOOL = 350;

function tokenStats({ dbPath, name, sinceMs }) {
  const store = openRead(dbPath);
  const since = Date.now() - sinceMs;
  const params = [since];
  let where = 'ts >= ?';
  if (name) {
    where += ' AND server_name = ?';
    params.push(name);
  }
  // Distinct tools called per server in window.
  const called = store.db
    .prepare(
      `SELECT server_name, COUNT(DISTINCT tool_name) AS n
       FROM events WHERE ${where} AND tool_name IS NOT NULL AND kind='response'
       GROUP BY server_name`,
    )
    .all(...params);
  // Distinct tools EVER advertised — proxied via distinct tool_name
  // observed in ANY tools/call response, lifetime (no time filter).
  // This is the floor; bodies would give an exact number.
  const lifetimeAdv = store.db
    .prepare(
      `SELECT server_name, COUNT(DISTINCT tool_name) AS n
       FROM events
       WHERE tool_name IS NOT NULL AND kind='response'
       ${name ? 'AND server_name=?' : ''}
       GROUP BY server_name`,
    )
    .all(...(name ? [name] : []));
  // If user captured bodies, attempt to parse a tools/list response.
  // We look for the most recent s2c response whose method was tools/list.
  const advFromBody = store.db
    .prepare(
      `SELECT server_name, body
       FROM events
       WHERE kind='response' AND method='tools/list' AND body IS NOT NULL
       ${name ? 'AND server_name=?' : ''}
       ORDER BY ts DESC`,
    )
    .all(...(name ? [name] : []));

  const advByServer = new Map();
  for (const row of advFromBody) {
    if (advByServer.has(row.server_name)) continue; // most recent already taken
    try {
      const parsed = JSON.parse(row.body);
      const tools = parsed && parsed.result && Array.isArray(parsed.result.tools) ? parsed.result.tools : null;
      if (tools) advByServer.set(row.server_name, tools.length);
    } catch (_) {
      // ignore malformed body
    }
  }
  const lifetimeByServer = new Map(lifetimeAdv.map((r) => [r.server_name, r.n]));
  const calledByServer = new Map(called.map((r) => [r.server_name, r.n]));

  const allServers = new Set([
    ...advByServer.keys(),
    ...lifetimeByServer.keys(),
    ...calledByServer.keys(),
  ]);

  const out = [];
  for (const srv of allServers) {
    const advertised = advByServer.has(srv) ? advByServer.get(srv) : lifetimeByServer.get(srv) ?? 0;
    const advertisedSource = advByServer.has(srv) ? 'tools/list body' : 'observed call set (lower bound)';
    const calledInWindow = calledByServer.get(srv) ?? 0;
    const wasted = Math.max(0, advertised - calledInWindow);
    out.push({
      server: srv,
      tools_advertised: advertised,
      tools_advertised_source: advertisedSource,
      tools_called_in_window: calledInWindow,
      estimated_tokens_per_session: advertised * TOKENS_PER_TOOL,
      estimated_wasted_tokens: wasted * TOKENS_PER_TOOL,
      tokens_per_tool_heuristic: TOKENS_PER_TOOL,
    });
  }
  out.sort((a, b) => b.estimated_wasted_tokens - a.estimated_wasted_tokens);
  store.close();
  return out;
}

// Format helpers for the CLI text output.
function fmtMs(v) {
  if (v == null) return '-';
  return `${v}`;
}
function fmtAgo(tsMs) {
  if (!tsMs) return 'never';
  const d = Date.now() - tsMs;
  if (d < 60_000) return `${Math.floor(d / 1000)}s ago`;
  if (d < 3_600_000) return `${Math.floor(d / 60_000)}m ago`;
  if (d < 86_400_000) return `${Math.floor(d / 3_600_000)}h ago`;
  return `${Math.floor(d / 86_400_000)}d ago`;
}

function pad(s, n) {
  s = String(s);
  return s.length >= n ? s : s + ' '.repeat(n - s.length);
}

function formatServerTable(rows) {
  if (rows.length === 0) return 'no events in window\n';
  const lines = [];
  lines.push([pad('server', 20), pad('calls', 8), pad('p50', 6), pad('p95', 6), pad('errors', 7), pad('tools', 6)].join(' '));
  for (const r of rows) {
    lines.push(
      [
        pad(r.server, 20),
        pad(r.calls, 8),
        pad(fmtMs(r.p50_ms), 6),
        pad(fmtMs(r.p95_ms), 6),
        pad(r.errors, 7),
        pad(r.distinct_tools, 6),
      ].join(' '),
    );
  }
  return lines.join('\n') + '\n';
}

function formatToolTable(rows) {
  if (rows.length === 0) return 'no tool calls in window\n';
  const lines = [];
  lines.push(
    [pad('server', 16), pad('tool', 28), pad('calls', 7), pad('p50', 6), pad('p95', 6), pad('err%', 6), pad('last_seen', 12)].join(' '),
  );
  for (const r of rows) {
    lines.push(
      [
        pad(r.server, 16),
        pad(r.tool, 28),
        pad(r.calls, 7),
        pad(fmtMs(r.p50_ms), 6),
        pad(fmtMs(r.p95_ms), 6),
        pad((r.error_rate * 100).toFixed(0), 6),
        pad(fmtAgo(r.last_seen_ms), 12),
      ].join(' '),
    );
  }
  return lines.join('\n') + '\n';
}

function formatTokenTable(rows) {
  if (rows.length === 0) return 'no observable token cost data yet\n';
  const lines = [];
  lines.push(
    'mcp-trace tokens — HEURISTIC (~350 tokens/tool). Real cost only observable inside Claude Code.\n',
  );
  for (const r of rows) {
    lines.push(
      `${r.server}: ${r.tools_advertised} tools advertised (${r.tools_advertised_source}) × ${r.tokens_per_tool_heuristic} = ~${r.estimated_tokens_per_session} tokens/session`,
    );
    lines.push(
      `  ${r.tools_called_in_window} tools called in window; estimated wasted budget: ~${r.estimated_wasted_tokens} tokens/turn`,
    );
  }
  return lines.join('\n') + '\n';
}

module.exports = {
  parseDuration,
  serverStats,
  toolStats,
  tokenStats,
  formatServerTable,
  formatToolTable,
  formatTokenTable,
  TOKENS_PER_TOOL,
};
