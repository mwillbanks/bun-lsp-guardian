# Bun LSP Guardian

![The Warden routes a diagnostic to the editor](https://raw.githubusercontent.com/mwillbanks/bun-lsp-guardian/main/apps/docs/src/hero.svg)

[![npm version](https://img.shields.io/npm/v/@mwillbanks/bun-lsp-guardian)](https://www.npmjs.com/package/@mwillbanks/bun-lsp-guardian)
[![Monthly downloads](https://img.shields.io/npm/dm/@mwillbanks/bun-lsp-guardian)](https://www.npmjs.com/package/@mwillbanks/bun-lsp-guardian)
[![Checks](https://github.com/mwillbanks/bun-lsp-guardian/actions/workflows/checks.yml/badge.svg)](https://github.com/mwillbanks/bun-lsp-guardian/actions/workflows/checks.yml)
[![Qualification](https://github.com/mwillbanks/bun-lsp-guardian/actions/workflows/qualification.yml/badge.svg)](https://github.com/mwillbanks/bun-lsp-guardian/actions/workflows/qualification.yml)
[![Coverage](https://codecov.io/gh/mwillbanks/bun-lsp-guardian/graph/badge.svg)](https://codecov.io/gh/mwillbanks/bun-lsp-guardian)

**Verify once. Share the evidence.** Guardian is a local MCP server for coding agents. It selects affected Bun tests and shares TypeScript and Bun lint results. Finish a related set of edits, then check it at handoff. A reviewer can reuse current results without running the same commands or reading another log.

[Get started](https://mwillbanks.github.io/bun-lsp-guardian/setup/) · [Client setup](https://mwillbanks.github.io/bun-lsp-guardian/clients/) · [Benchmarks and limitations](https://mwillbanks.github.io/bun-lsp-guardian/benchmarks/)

## Developer preview: 0.2.0

In a [four-agent OpenCode study](https://mwillbanks.github.io/bun-lsp-guardian/benchmarks/), managed teams used 42.5% less model input and 26.6% less agent time across 66 matched successes. Native teams passed 70 of 70 attempts. Managed teams passed 66 of 70. All four misses involved a revised handoff.

Use Bun 1.5.0 with TypeScript 7 in a trusted project. Guardian executes project code. Keep independent CI for release decisions.

Install Guardian globally:

```sh
bun install -g @mwillbanks/bun-lsp-guardian
```

Preview registration, then connect the client you use:

```sh
guardian setup --client codex --dry-run
guardian setup --client codex
guardian doctor
guardian skills setup
```

Choose `claude`, `codex`, `opencode` or `all`. Restart the client from the project root. Request `get_status` with `{}` for the initial workspace check. Treat unavailable providers as incomplete. Use `guardian status` outside MCP instead of starting another check in parallel.

For an example change to `src/cart.ts`, request `get_status` with `{"scope":"affected","files":["src/cart.ts"],"brief":true}`. A scoped pass does not certify the entire workspace. Ask the lead to verify the integrated result before signing off.

Launch the host from the consumer root containing `tsconfig.json` and `package.json`. Install Bun 1.5.0 and TypeScript 7 there. Guardian uses `bun lint --no-script` from the consumer root. Keep Bun and Guardian on PATH. If needed, use the absolute path from `command -v guardian`. The server checks its working directory, not the package directory.

Claude Code project `.mcp.json`:

```json
{
  "mcpServers": {
    "guardian": {
      "command": "guardian",
      "args": [],
      "env": { "GUARDIAN_SHARED": "1" }
    }
  }
}
```

Codex project `.codex/config.toml` (replace the project path):

```toml
[mcp_servers.guardian]
command = "guardian"
cwd = "/work/project"
env = { GUARDIAN_SHARED = "1" }
```

OpenCode `opencode.json`:

```json
{
  "mcp": {
    "guardian": {
      "type": "local",
      "command": ["guardian"],
      "environment": { "GUARDIAN_SHARED": "1" },
      "enabled": true
    }
  }
}
```

Use stdio without arguments for MCP. For a standalone test language server, run `node_modules/.bin/guardian --guardian-lsp`. Confirm get_status reports all required providers. Do not start another validation service.

Save a coherent edit. Call get_status with `{"scope":"affected","files":["src/example.ts"],"compact":true}`. Include every changed path relative to the consumer root.

Inspect status, workspaceStatus, generation, pending and provider states. Report unavailable or pending checks as incomplete. Use get_details with `{"id":"returned-id"}` for historical diagnostics. Call get_coverage for coverage evidence. Request unscoped get_status for full workspace acceptance. Never promote affected PASS to workspace PASS.

Use force_run only for an intentional rerun. Send notifications/cancelled with the original requestId to cancel a superseded request. Request fresh status after STALE or another edit.

Start each client from the same consumer root with GUARDIAN_SHARED=1. Keep a parent client connected. Assign disjoint edits and share one verification owner. Never terminate that owner to cancel a request.

Hand off ownerId, revision, generation, scope, changed paths, verdict and detail ID. Reuse current evidence without polling. After STALE, an edit, an expired ID or an uncertain handoff, request fresh get_status. Report missing providers explicitly. The parent checks the workspace once after integration.

## Test runner capacity

Guardian runs batches serially under one 55-second test budget. It splits selections at the platform argument limit or a 10-second estimated batch cost. Estimates use prior JUnit case durations in this session. A file always stays together.

A root `bunfig.toml` keeps the suite in one process by default. Set `GUARDIAN_TEST_BATCHES=single` when tests depend on shared process state. Set `GUARDIAN_TEST_BATCHES=serial` only when each batch can initialize its own preload and state. A path or single-process selection that exceeds argument capacity returns `ERROR` before launch.

Use `GUARDIAN_PROFILE=1` for queue time and per-batch `runnerMetrics` in full results. These include argument bytes, peak RSS, phase timings and file durations. A timeout or external signal leaves the selection unverified. Missing or incomplete reports cannot certify a pass.

## TanStack Intent skills

Guardian includes three skills. The global command reads them without adding dependencies to your project.

```sh
guardian skills list
guardian skills load @mwillbanks/bun-lsp-guardian#setup
guardian skills load @mwillbanks/bun-lsp-guardian#affected
guardian skills load @mwillbanks/bun-lsp-guardian#handoff
```

To give agents these commands, run `guardian skills setup` in the project root. It creates or appends to `AGENTS.md` once. It does not change your package manifest or configure an MCP client.

## Optional MCP features

Check the tool schema before sending `brief: true` to `get_status`. Use `compact: true` when brief output is unavailable. Both formats preserve the requested scope. A subscription can report changes without sending them to the model. Keep the four tools available even when the client supports events. No editor plugin is required.

If the test worker disconnects, Guardian signals a gap. Read a fresh snapshot. Active watches prepare the replacement worker together. Passive subscriptions wait for the next check. Worker generations can restart, but the owner's event sequence continues.

Continuous feedback is optional. Finish related edits before requesting affected status. At handoff, reuse only current evidence for the required files and checks. Before accepting integrated work, verify the workspace with `get_status` and `{}`. A notification or successful agent exit alone cannot certify the result.
