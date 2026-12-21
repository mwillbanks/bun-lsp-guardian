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

## Install and run

Install Guardian globally:

```sh
bun install -g @mwillbanks/bun-lsp-guardian
```

Setup reports existing Guardian launches under other registration names. It preserves unrelated servers and their settings.

Preview registration, then connect the client you use:

```sh
guardian setup --client codex --dry-run
guardian setup --client codex
guardian doctor
guardian skills setup
```

Choose `claude`, `codex`, `opencode` or `all`. Restart the client from the project root. Request `get_status` with `{}` for the initial workspace check. Treat unavailable providers as incomplete. Use `guardian status` outside MCP instead of starting another check in parallel.

For an example change to `src/cart.ts`, request `get_status` with `{"scope":"affected","files":["src/cart.ts"],"brief":true}`. A scoped pass does not certify the entire workspace. Ask the lead to verify the integrated result before signing off.

For a source build, install this checkout with `bun install --frozen-lockfile`. Run `bun run build` and install the single executable with `install -m 755 bin/mcp-lsp-bridge ~/.bin/guardian` after creating `~/.bin`. Start it without arguments for MCP or with `--guardian-lsp` for standalone test LSP. Compiled mode does not need a separate Bun test executable. Both modes require the consumer's TypeScript installation, root `tsconfig.json` and Bun 1.5.0 on PATH for the default combined check.

Start the MCP process **in the consumer root**. The supplied `.mcp.json` is for this checkout. For another project, use the global command or its absolute path from `command -v guardian`:

```json
{
  "mcpServers": {
    "guardian": {
      "command": "guardian",
      "env": { "GUARDIAN_SHARED": "1" }
    }
  }
}
```

For source mode use command `bun` and arguments `["/absolute/path/to/bun-lsp-guardian/packages/guardian/mcp-lsp-bridge.ts"]`. Use a trusted checkout: verification runs project tests, preloads and tools. Qualification uses Bun 1.5.0, TypeScript 7.1.2 and @types/bun 1.5.0. Guardian uses TypeScript 7's asynchronous native API for project diagnostics. Guardian runs `bun lint --no-script` in the consumer root. Bun reads the project lint configuration and skips the package lint script.

## Agent workflow

**Use Guardian instead of gate-runner, not alongside it.** The supplied MCP configuration enables a shared verification owner on macOS and Linux. Compatible clients in the same checkout reuse one inventory, test coordinator and provider session. They retain separate compact response history. No manually managed service or status database is required. Keep a parent client connected to retain evidence across workers. After the last disconnect, the owner waits five seconds for another client before closing. Shared launches remove transient `…/arg0/codex-arg0-*` and `…/.codex/tmp/arg0-macos/codex-arg0XXXXXX` directories (six alphanumeric characters on macOS) from the owner’s PATH and its identity. Different builds, environments or workspaces use separate owners. Omit GUARDIAN_SHARED on hosts without Unix sockets.

The editing agent checks its affected files. Hand off the ownerId, revision, generation, scope, paths, verdict and detail ID. Compatible clients can fetch historical details from the same owner. If inputs may have changed, request current status instead. The parent requests workspace completion once when required. No polling, second watcher, or forced rerun is needed.

1. Save edits. Prefer `get_status({"scope":"affected","files":["src/math.ts"],"compact":true})` for known changes. Include every changed path. This selects affected tests, not a partial type or lint check. Use `get_status({})` for workspace completion, including previously pending suites.
2. Inspect status, scope, generation, verifiedGeneration, providers, testSummary, executedFiles and diagnostics. A targeted PASS does not certify the entire workspace.
3. Call `force_run({"files":["tests/math.test.ts"]})` to repeat one suite or `force_run({})` for the complete selection. Use this after changing external state.
4. Call `get_coverage({"files":["src/math.ts"]})` for uncovered executable lines. Source inputs select consumers. Test inputs select suites. Omit files to measure all tests. Require complete evidence; an unmeasured source is not fully covered.

PASS requires current evidence from all required checks. FAIL reports confirmed errors. ERROR indicates incomplete or invalid evidence. UNAVAILABLE means a provider could not run. STALE means files changed during verification; request status again. Verification requests queue during active work. Send MCP `notifications/cancelled` with the original requestId to withdraw a request. Disconnecting also withdraws outstanding requests. A matching subscriber can keep the work alive. Never terminate the shared owner to cancel one request. Do not infer success from silence, warnings or a partial provider list.

Check provider reasons when a tool is missing. Restore dependencies and configuration, then request a full run. Restart after replacing installed dependencies. GUARDIAN_TYPES=off or GUARDIAN_LINT=off explicitly disables that check and narrows the verdict. Do not use these options for combined qualification.

### Evidence and scope

A scoped PASS can coexist with workspaceStatus FAIL or UNVERIFIED. Inspect pending, selected, executed, reused and selectionReason. Unknown targets and empty selections cannot pass. A configuration or shared setup change can affect every suite. Guardian uses native Bun with explicit test paths. It does not bundle suites or run an unfiltered command for an empty selection.

Compact status includes provider states, diagnosticCount, added and cleared diagnostics since the previous verified compact response for the same path list. Use `get_details({"id":"<returned id>"})` for that historical response. IDs expire on eviction or restart. Oversized responses return full details directly. Keep one bridge per workspace and session. Do not follow every scoped call with a full check.

Set `GUARDIAN_HERMETIC=1` only if all test inputs are tracked and deterministic. This enables bounded, process-local restoration of matching outcomes and complete coverage. The key includes the entire tracked snapshot, exact suite set, coverage mode, runtime and environment. External services, generated files outside inventory and changing dependencies invalidate this assumption. Leave it off for those projects. Force runs bypass reuse. Restart all connected clients after changing external inputs or installed tools. Local symlinks must resolve to inventoried workspace inputs. External or dangling input links prevent verification.

## Architecture

Paths below start in `packages/guardian/`.

- `mcp-lsp-bridge.ts`: newline-delimited MCP, concurrent provider dispatch, compact responses and a final generation check against the test server.
- `bun-test-lsp.ts`: Content-Length LSP, diagnostics and bunTest/status, bunTest/run and bunTest/coverage. In standalone mode it schedules verification after file events. Bridged mode reconciles changes and verifies on request.
- `src/workspace`: one watcher, content inventory, aliases, workspace exports and reverse dependency selection.
- `src/verification` and `src/test`: serialized generations, native test subprocesses, run-specific JUnit and LCOV evidence.
- `src/lsp`: framed transport, persistent TypeScript compiler worker and fresh Bun lint JSON checks. Unchanged status calls can reuse completed provider evidence.

## Qualification

After building, use `bun run qualify`, `bun run qualify:native` and `bun tests/protocol/distribution.ts`. Each creates a disposable consumer or isolated transport fixture. The CI workflow also produces an independent native evidence manifest. Local runs without that manifest assert scenario expectations and report independent=false. Use independent CI for acceptance.

Run `bun run test:coverage` to measure the production runtime, including both entry points in process. The gate requires more than 95% for lines and functions separately. See the [coverage guide](apps/docs/content/coverage.md).

## Documentation

Run `bun run docs:build` and `bun run docs:verify` for the static site. Set `GUARDIAN_DOCS_BASE=/bun-lsp-guardian/` for both commands to check the GitHub Pages path.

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

Continuous feedback is optional. Finish related edits before requesting affected status. At handoff, reuse only current evidence for the required files and checks. Before accepting integrated work, verify the workspace with `get_status` and `{}`. A notification or successful agent exit alone cannot certify the result.
