# Changelog

## [0.1.0](https://github.com/froggychips/mcp-trace/releases/tag/v0.1.0) (2026-05-22)


### Features

* stdio MITM proxy between MCP clients and servers (`mcp-trace proxy <name> -- <command>`)
* per-event JSON-RPC metadata logging to local SQLite via Node's built-in `node:sqlite`
* privacy-by-default: bodies require `--capture-body` **and** `MCP_TRACE_CAPTURE_BODY_CONFIRMED=1`
* `stats [name]` — per-server summary (call count, p50/p95 latency, error rate)
* `tools [name]` — per-tool usage breakdown
* `tokens [name]` — heuristic estimate of "wasted token budget" per server
* zero npm dependencies; Node 22+ required (built-in `node:sqlite`)


### Notes

* v0.1.0 is functional and tested but pre-1.0 — schema migrations between versions may not be automated until v0.2.
* HTTP transport not yet supported. Stdio only.
