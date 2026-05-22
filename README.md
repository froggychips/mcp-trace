# mcp-trace

[![ci](https://github.com/froggychips/mcp-trace/actions/workflows/ci.yml/badge.svg)](https://github.com/froggychips/mcp-trace/actions/workflows/ci.yml)
[![node](https://img.shields.io/badge/node-%E2%89%A522-brightgreen)](https://nodejs.org/)
[![license](https://img.shields.io/badge/license-MIT-blue)](./LICENSE)

**Homepage:** [mcp.froggychips.xyz](https://mcp.froggychips.xyz)

Stdio MITM proxy that logs JSON-RPC traffic between an MCP client (Claude Code, any other MCP host) and an MCP server to a local SQLite file. Sister project to [mcp-skills-vault](https://github.com/froggychips/mcp-skills-vault) — vault answers *what to install safely*, trace answers *what is it actually doing after install*.

Zero npm dependencies. Node 22+ built-ins only (`node:sqlite`, `node:child_process`, `node:readline`).

## Why

MCP servers are black boxes. After you install one, every tool it advertises costs roughly 200–500 tokens of system prompt per Claude turn. You don't know:

- Which tools actually get called vs. dead weight
- Latency of each tool, error rates
- Whether the same handful of methods dominates every session

`mcp-trace` makes that observable, without sending anything off-machine.

## Privacy by default

Bodies are **never** logged by default. Per JSON-RPC frame we record only metadata:

| Column | Meaning |
| --- | --- |
| `ts` | unix milliseconds |
| `server_name` | the `<name>` you gave to `mcp-trace proxy` |
| `direction` | `c2s` (client→server) or `s2c` (server→client) |
| `kind` | `request`, `response`, `notification`, or `parse_error` |
| `method` | JSON-RPC method (e.g. `tools/call`, `tools/list`) |
| `rpc_id` | JSON-RPC id (used for pairing) |
| `tool_name` | the `params.name` on a `tools/call` |
| `latency_ms` | computed by pairing request → response by id |
| `error_code` | JSON-RPC `error.code` if the response was an error |
| `payload_size_bytes` | byte size of the raw line |
| `body` | **NULL** unless you opted into `--capture-body` |

Opt into `--capture-body` with eyes open — the proxy will refuse without `MCP_TRACE_CAPTURE_BODY_CONFIRMED=1` or an interactive confirmation on stderr.

## Install

```bash
git clone https://github.com/froggychips/mcp-trace.git
cd mcp-trace
node bin/mcp-trace.cjs --version
```

Zero deps. Requires Node 22+ for `node:sqlite`.

- **Node 25+** (e.g. v25.9): `node:sqlite` is enabled by default. Just works.
- **Node 22 / 24**: `node:sqlite` is experimental and requires `--experimental-sqlite`. If you're on those versions, run as `node --experimental-sqlite bin/mcp-trace.cjs ...`. The module load will throw a clear error if the flag is missing.

## Use

Wrap your MCP server in a `.mcp.json` (or `~/.claude.json`) entry. Replace your existing `command`/`args` so they point at `mcp-trace` first, with the real server after `--`:

```json
{
  "mcpServers": {
    "github": {
      "command": "node",
      "args": [
        "/abs/path/to/mcp-trace/bin/mcp-trace.cjs",
        "proxy",
        "github",
        "--",
        "docker", "run", "-i", "--rm",
        "-e", "GITHUB_PERSONAL_ACCESS_TOKEN",
        "ghcr.io/github/github-mcp-server@sha256:..."
      ],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_TOKEN}" }
    }
  }
}
```

Restart Claude Code, ask it something that uses GitHub tools, and:

```bash
node bin/mcp-trace.cjs stats
# server               calls    p50    p95    errors  tools
# github               42       180    420    1       7

node bin/mcp-trace.cjs tools github
# server           tool                         calls   p50    p95    err%   last_seen
# github           search_repositories          18      130    260    0      2m ago
# github           create_issue                 0       -      -      0      never
```

By default the DB lives at `~/.mcp-trace/traces.db`. Override with `--db /some/other/path.db`.

## Token-cost estimate

```bash
node bin/mcp-trace.cjs tokens github
# mcp-trace tokens — HEURISTIC (~350 tokens/tool). Real cost only observable inside Claude Code.
#
# github: 47 tools advertised (tools/list body) × 350 = ~16450 tokens/session
#   12 tools called in window; estimated wasted budget: ~12250 tokens/turn
```

The 350-tokens-per-tool number is a heuristic. The real cost is only observable inside Claude Code itself. This is a "you're probably leaving N tokens on the table" estimate, not an accounting tool.

Without `--capture-body`, `mcp-trace` doesn't know how many tools the server advertised — it can only count tools it has *seen called*, which is a lower bound. If you've opted into body capture and there's a `tools/list` response in the DB, the count becomes exact.

## Redaction

When you do enable `--capture-body`, you can redact patterns before they hit disk:

```bash
node bin/mcp-trace.cjs proxy github \
  --capture-body \
  --redact 'ghp_[A-Za-z0-9]{36}' \
  --redact 'Bearer [A-Za-z0-9_.-]+' \
  -- ...
```

`--redact` is repeatable; each pattern is compiled as a global regex and replaced with `[REDACTED]` before insert.

## Schema

```sql
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  server_name TEXT NOT NULL,
  direction TEXT NOT NULL,         -- 'c2s' | 's2c'
  kind TEXT NOT NULL,              -- 'request' | 'response' | 'notification' | 'parse_error'
  method TEXT,
  rpc_id INTEGER,
  tool_name TEXT,
  latency_ms INTEGER,
  error_code INTEGER,
  payload_size_bytes INTEGER NOT NULL,
  body TEXT                        -- NULL unless --capture-body
);
```

The DB opens in WAL mode so multiple proxied servers can write concurrently. You can `sqlite3 ~/.mcp-trace/traces.db` and ad-hoc query it without stopping anything.

## Limitations in v0.1.0

- **Stdio transport only.** No HTTP transport yet. (The MCP SDK supports both; Claude Code uses stdio by default.)
- **Line-delimited JSON only.** If a server uses LSP-style `Content-Length:` framing, the proxy still forwards bytes byte-for-byte, but each pre-frame chunk gets logged as a `parse_error`. v0.1 chose not to handle both wire formats.
- **No dashboards, no web UI.** A SQLite file and three CLI subcommands.
- **Token cost is a heuristic.** See above.

## Roadmap (not in v0.1)

- OTEL exporter
- Cloudflare Workers + Analytics Engine target for multi-machine aggregation
- HTTP transport
- Per-tool body redaction policies (capture some methods' bodies, not others)
- A `tail` subcommand for live streaming

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for local dev, schema-change policy, and the privacy review checklist that PRs touching body capture must include.

## Security

See [SECURITY.md](./SECURITY.md) for the threat model and private reporting channels. Don't open public issues for privacy regressions.

## License

MIT. © froggychips.
