# Security Policy

## Supported Versions

| Component | Supported |
|---|---|
| `bin/mcp-trace.cjs` (current) | ✅ |
| `src/proxy.cjs` (current) | ✅ |
| `src/store.cjs` (current) | ✅ |
| `src/jsonrpc.cjs` (current) | ✅ |
| `src/stats.cjs` (current) | ✅ |
| Tagged `v0.1.x` releases | ✅ (active line) |

Older commits are not patched — update to `HEAD` of `main` or the latest `v0.1.x` tag.

## Reporting a Vulnerability

Please report privately — do **not** open a public GitHub issue for security matters.

- **Telegram:** [@froggychips](https://t.me/froggychips)
- **Email:** big@froggychips.xyz

Include: reproduction steps, what you expected vs. what happened, the Node version, and the SHA of the commit you're testing against.

## What this project is, and is not

`mcp-trace` is an **observability proxy.** Its job is to make the JSON-RPC traffic between an MCP client and an MCP server visible to you, locally, without becoming a credential-exfiltration channel pointed at your own disk.

It is *not*:

- A security tool. It does not block, filter, or sanitise traffic — every byte the client sends reaches the server unmodified, every byte the server sends reaches the client unmodified.
- A runtime sandbox. It does not constrain what the MCP server can do.
- A credentials vault. The SQLite DB is plain-text on disk, protected by file permissions only.

It is verbose if you tell it to be, with explicit guardrails against accidentally doing so. The threat model below is about those guardrails.

## Threat Model

### In scope

- **Proxy crash drops client→server bytes.** The proxy sits on the wire. If it dies mid-frame, the client's request is lost. The forwarding path is designed to be byte-synchronous and non-blocking on logging, so logging errors cannot cause this — but a logic bug *could*. This is the most critical failure mode.
- **Default body-capture path leaks secrets.** A regression that causes the `body` column to be populated without the user opting in via `--capture-body` + `MCP_TRACE_CAPTURE_BODY_CONFIRMED=1`. Tokens, OAuth secrets, signed URLs flow through MCP frames — a quiet capture is functionally identical to malware.
- **SQLite file world-readable.** The DB is created at `~/.mcp-trace/traces.db` (or wherever `--db` points). If file permissions allow other users on the same machine to read it, the metadata (or, if opted in, bodies) leak.
- **`--capture-body` accepts a confirmation the user didn't realise they were giving.** For example: a stale `MCP_TRACE_CAPTURE_BODY_CONFIRMED=1` exported in a shell rc and forgotten. Or an interactive prompt that defaults to "yes." The flag is a deliberate keystroke per session by design.
- **Redaction patterns silently fail.** `--redact 'ghp_[A-Za-z0-9]{36}'` not matching what it claims to match — the user sees their secret in the DB anyway.

### Out of scope

- Vulnerabilities in the MCP server itself. Report those to the server's maintainers.
- Vulnerabilities in `node:sqlite` or other Node built-ins. File an issue against Node itself; track it here only if a workaround is needed.
- Attacks requiring local write access to the user's home directory. If an attacker can already write `~/.bashrc`, they don't need this proxy.
- The MCP client's behaviour. We forward bytes; we don't validate them.

## Sensitive Surfaces

### The data path — must never block on logging

`src/proxy.cjs` is the tee. The contract:

1. Bytes received from the client are written to the server's stdin **before** any parsing or logging happens.
2. Bytes received from the server are written to the client's stdout **before** any parsing or logging happens.
3. The logging side (parse → SQLite insert) runs from the tee'd copy, off the forwarding hot path. Errors there increment a `dropped_events` counter and continue.

Any PR that introduces an `await` between "receive bytes" and "write bytes downstream" is a regression. Reviewers: read the diff for this specifically.

### The opt-in body capture

Two independent gates, both required:

1. **CLI flag:** `--capture-body` must be passed explicitly. Not a config-file default. Not an env var enable.
2. **Confirmation:** Either `MCP_TRACE_CAPTURE_BODY_CONFIRMED=1` in the environment *or* an interactive y/N prompt on stderr. Defaults to no.

Redaction patterns supplied via `--redact` are compiled as global regexes and applied **before** the SQLite insert. If you add a new pattern source, it must apply at the same point in the call chain — not after, not optionally.

A change that lets either gate be skipped (e.g. a JSON config file, or an env-var shortcut to the flag) is a privacy regression and is treated as Critical severity.

### The SQLite file permissions

The DB file (default `~/.mcp-trace/traces.db`) is created by `node:sqlite` via `open()`. v0.1.0 does not explicitly `chmod 600` on creation — it relies on the user's umask. **This is documented as a known limitation** and tracked for v0.2: the next release will explicitly chmod the DB file to `0600` on first open.

If your umask is `022` (default on most distros), the DB is `0644` — world-readable. On a shared machine this matters. Workaround until v0.2: `chmod 600 ~/.mcp-trace/traces.db` after first run.

### The `--redact` flag

Each `--redact` argument is compiled as a global regex (`new RegExp(pattern, 'g')`) and applied to the body string before insertion. Two failure modes to be aware of:

- **Pattern doesn't match what you think it matches.** Test your regex against a known sample before relying on it.
- **Replacement leaks position.** The replacement string is the fixed literal `[REDACTED]` — same length regardless of input. Future PRs that vary the replacement length to "preserve structure" would leak partial information about the original; that's a regression.

### `parse_error` events

When a frame doesn't parse as JSON, the proxy records a `parse_error` event with the raw line length only — **not** the content. A regression here that logs the raw line in a `parse_error` event body is a privacy regression equivalent to default body capture.

### The `--db` flag

`--db /some/other/path.db` lets the user redirect the DB to an arbitrary location. The proxy does not validate the path is inside `$HOME` or outside of e.g. `/tmp` (shared). This is intentional — power users may want `/private/var/...` paths. But it means a misconfigured `--db /tmp/traces.db` on a shared machine is a leak the proxy will not warn about. Documented in the README under *Use*.

## Privacy Notes

- No telemetry. No network calls in the proxy code path. Ever.
- The proxy reads stdin (from the parent client) and writes stdout (to the parent client); the only outbound side channel is the SQLite file on local disk.
- The `stats`, `tools`, and `tokens` subcommands are read-only against the local DB — they make no network calls.
- The DB file path is logged to stderr on proxy startup so the user knows where bytes are going. Never silenced.

## Known Limitations (v0.1.0)

- **SQLite file permissions** are inherited from umask, not explicitly chmod'd. Fix in v0.2. Workaround: `chmod 600` after first run.
- **No automated schema migration** between minor versions. Schema changes between v0.1.x and v0.2 will require deleting the DB. Documented in CONTRIBUTING.md and CHANGELOG.md.
- **Token-cost estimate is heuristic** (~350 tokens/tool). Not a security issue — clearly labelled in the README — but worth flagging because users may treat the number as exact.
- **Body capture confirmation is per-process**, not per-tool-call. Once a session has confirmed body capture, every frame's body is captured until the proxy exits. There is no "capture this one call" granularity in v0.1.

## Response SLA

| Severity | Example | Target response |
|---|---|---|
| Critical | Default body capture leak; proxy drops client bytes | Patch within 48 h |
| High | `--capture-body` gate bypassable; redaction silently fails | Patch within 7 days |
| Medium | DB file permissions issue on a specific platform | Patch within 14 days |
| Low | Docs / UX / accuracy of heuristic | Best effort |
