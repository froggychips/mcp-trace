# Contributing

Thanks for considering a contribution. `mcp-trace` is a runtime proxy that sits between an MCP client and an MCP server, so the bar for changes is *"does it stay invisible on the data path and honest about what it captures."* This file is the rule set.

For anything touching body capture, redaction, or the SQLite writer, read [SECURITY.md](./SECURITY.md) first — that's the source of truth for what counts as a regression.

---

## Project goals (and non-goals)

The three rules from [PHILOSOPHY.md](./PHILOSOPHY.md), in code-review form:

| Rule | What it rules out |
|---|---|
| **Privacy by default** | Any change that captures bodies, headers, or arguments without going through `--capture-body` + `MCP_TRACE_CAPTURE_BODY_CONFIRMED=1`. No "debug mode" backdoors. |
| **Transparent on the data path** | Any change that awaits on logging before forwarding bytes downstream. The proxy is a tee, not a queue. Logging failures must increment a counter and continue. |
| **Boring** | Web UIs, daemons, dashboards, push-style exporters in v0.1.x. The artefact is a SQLite file and three subcommands. |

Non-goals (for now — these may move into the roadmap later, but PRs that just add them will be closed):

- HTTP transport (stdio only in v0.1)
- A streaming `tail` subcommand
- OTEL / OpenTelemetry exporter
- Multi-machine aggregation, Cloudflare/CDN targets
- Anomaly detection or anything described as "AI-powered"

If you want one of those, open an issue first so we can talk about scope.

---

## Local development

```bash
git clone https://github.com/froggychips/mcp-trace.git
cd mcp-trace
node --version    # must be >= 22; --experimental-sqlite required on 22/24

# Unit tests — fast, offline, no install step
node --test tests/*.test.cjs

# On Node 22 or 24, sqlite is experimental, so:
node --experimental-sqlite --test tests/*.test.cjs
```

No `npm install` step. Zero runtime dependencies. The repo is checked in ready to run.

If you want to smoke-test against a real MCP server:

```bash
# Replace with any MCP server command you have installed
node bin/mcp-trace.cjs proxy myserver -- node /path/to/server.cjs
# in another shell:
node bin/mcp-trace.cjs stats
```

---

## Schema changes

The SQLite schema is in [`src/store.cjs`](./src/store.cjs) (`SCHEMA` constant). Until v1.0, the schema is allowed to break between minor versions, but **not within a minor version**.

If you change the schema:

1. Bump the **minor** version in `package.json` (v0.1.x → v0.2.0). Patch releases must stay compatible with the existing on-disk format.
2. Document the change in `CHANGELOG.md` under a `### Breaking` heading.
3. Either: ship a one-shot migration (`ALTER TABLE …` inside `loadSqlite()` / `open()`), or: document the recovery path in the changelog (e.g. *"delete `~/.mcp-trace/traces.db` — historical data is not worth keeping for v0.x"*).
4. Update the README's *Schema* section. The schema block in the README is the user-facing contract — keep it identical to the code.

Schema migrations between *minor* versions become automatic in v0.2 onwards. v0.1.x users get the manual delete path.

---

## Privacy review (any PR that touches body capture)

If the PR diff touches any of these paths, the privacy checklist below is required in the PR description:

- `src/proxy.cjs` lines that handle body capture or the `captureBody` flag
- `src/store.cjs` `insert()` — the only place a `body` column value is written
- The `--capture-body` flag parsing in `bin/mcp-trace.cjs`
- Any new redaction logic

Checklist (paste into the PR body, tick each line):

- [ ] `body` column stays `NULL` when `captureBody` is false (covered by `body column stays NULL when caller did not provide a body` test — does it still pass?)
- [ ] `--capture-body` still requires either `MCP_TRACE_CAPTURE_BODY_CONFIRMED=1` or an interactive confirmation. No new bypass path.
- [ ] Redaction patterns run **before** the SQLite insert, not after. Verify by reading the call site, not just the test.
- [ ] No new stderr/stdout printing of raw bodies. The proxy must not become its own leak channel.
- [ ] README's *Privacy by default* and *Redaction* sections updated if user-visible behaviour changed.
- [ ] If a new capture flag is added, document the threat model addition in SECURITY.md.

A PR that fails any of these will not merge, even if the unit tests are green.

---

## Coding conventions

- **Zero dependencies.** Node built-ins only (`node:sqlite`, `node:child_process`, `node:readline`, `node:fs`, `node:path`, `node:os`, `node:test`). Adding an npm dependency is a separate discussion before the PR — open an issue first.
- **CommonJS, not ESM.** Files are `.cjs`. The CLI ships as a single-file-per-command layout under `src/`. ESM migration is a separate (post-1.0) discussion.
- **`'use strict';`** at the top of every source file.
- **`src/mcp_stdio.cjs` is vendored.** It's the shared JSON-RPC wire layer (`LineSplitter` / `parseFrame` / `Correlator`), kept byte-identical with the copy in [mcp-skills-vault](https://github.com/froggychips/mcp-skills-vault) (`mcp-ecosystem-intelligence/scripts/lib/mcp_stdio.cjs`). Edit it there and re-copy, or copy here and port back — don't let the two drift. `src/jsonrpc.cjs` just re-exports from it.
- **One feature per PR.** A feature plus a refactor in the same PR is two PRs.
- **Tests live in `tests/*.test.cjs`.** Use `node:test` and `node:assert/strict`. No test framework.
- **Conventional Commits** for PR titles and squash-merge messages: `feat:` → minor bump, `fix:` → patch, `BREAKING CHANGE:` in the body → major. The `release` workflow reads these.
- **Imperative mood**, focused on *why* not *what*. Diff is the *what*.

---

## Reporting bugs

Open a GitHub issue with:

- Node version (`node --version`)
- OS (macOS / Linux distro)
- The `mcp-trace` subcommand and full arguments
- What you expected vs. what happened
- The SHA you're running against (`git rev-parse HEAD`)

If the bug is a privacy regression (body content visible where it shouldn't be, opt-in flag bypassable) — **don't file a public issue.** See SECURITY.md for the private channels.

---

## Releasing

Manual flow in v0.1: bump `package.json` version, update `CHANGELOG.md`, tag (`git tag -a v0.1.x -m '…'`), push the tag. The `release` workflow extracts the matching section from `CHANGELOG.md` and creates the GitHub release.

`release-please` is on the roadmap for v0.2 once the schema-migration story is automated and the cadence justifies the config surface.
