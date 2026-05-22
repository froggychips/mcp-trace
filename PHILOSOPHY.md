# Philosophy

`mcp-trace` exists because MCP servers are black boxes after you install them. The sister project, [mcp-skills-vault](https://github.com/froggychips/mcp-skills-vault), answers *what to install safely*. This project answers *what is it actually doing*.

Three constraints. Each one rules out a class of features that other observability tools enable by default.

## 1. Privacy by default

Bodies are not logged unless the user explicitly opts in.

This is the headline distinction. A trace tool that captures full request and response payloads by default is, in practice, a credential-exfiltration tool you installed on yourself. Tokens, OAuth secrets, signed URLs, customer data — they all flow through MCP frames. If you crank up a default body-capturing logger pointed at your filesystem, you've built the same thing an attacker would.

So the default is metadata only: timestamps, method names, tool names, byte counts, latencies, error codes. Everything you need to answer *"which tools dominate my sessions and how slow are they"* without anything you'd be afraid to email to a stranger.

Body capture exists because you sometimes need it to debug a real problem. But it requires:

1. An explicit `--capture-body` flag,
2. Either `MCP_TRACE_CAPTURE_BODY_CONFIRMED=1` in the environment **or** an interactive y/N prompt on stderr.

You cannot turn it on by accident. You cannot turn it on in your shell rc and forget. Each session that enables it required a deliberate keystroke or environment variable.

## 2. Transparent

The proxy must not modify any byte on the data path. Ever.

The forwarding path is `parent stdin → child stdin` and `child stdout → parent stdout`. Bytes flow through immediately on every chunk. The sniffer is a *tee* — a copy is fed into a line splitter and a JSON-RPC parser, but the original chunk is written downstream first, synchronously, with no awaiting.

If a line fails to parse, the proxy logs a `parse_error` event with the raw line length and **still forwards the bytes**. If the SQLite write fails for any reason — database locked, disk full, schema drift — the proxy increments a `dropped_events` counter on stderr and continues. It never blocks the data path on logging.

This is the rule that keeps mcp-trace safe to leave on permanently. The worst-case failure mode is "your trace DB is missing some rows," not "your MCP connection hung."

## 3. Boring

No dashboards in v0.1. No web UI. No anomaly detection. No "AI-powered insights."

A SQLite file. Three CLI subcommands: `stats`, `tools`, `tokens`. WAL mode so two proxies can write at once. You can `sqlite3 ~/.mcp-trace/traces.db` and write your own queries the moment the built-in ones aren't enough.

The temptation in observability tooling is to add a layer: a web server, an exporter, a streaming dashboard. Each layer adds a moving part to maintain, a port to expose, a process to keep alive. `mcp-trace` is the file plus the proxy. Nothing else runs unless you start it.

The roadmap has more ambitious targets — OTEL, multi-machine aggregation, HTTP transport — but the v0.1 release exists to prove the core claim: that you can observe MCP traffic *honestly*, without becoming the thing you were trying to protect yourself from.
