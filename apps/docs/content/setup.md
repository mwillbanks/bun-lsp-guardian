---
title: Get started
description: Install Guardian and request your first workspace result.
---

# Get started

Use Bun 1.4.5 in a trusted checkout. Guardian runs project tests, preloads and tools.

## Install globally

Install Guardian once for all your projects:

```sh
bun install -g @mwillbanks/bun-lsp-guardian
```

Run `command -v guardian` to check the executable path. Keep Bun and Guardian on your client's PATH. Install TypeScript 7 and Oxlint in each project.

## Build from source

From the Guardian repository root, run:

```sh
bun install --frozen-lockfile && bun run build
```

The build creates `bin/mcp-lsp-bridge`. Record its absolute path. The compiled server includes the Bun test runtime.

## Verify the checkout

1. [Connect your client](clients.md) from your project root. For a source build, replace `guardian` in the command field with the absolute path to `bin/mcp-lsp-bridge`.
2. Ask the agent to call `get_status` with `{}`.
3. Inspect `status`, `workspaceStatus`, `pending` and the test, type and lint providers. Expect a workspace `PASS` only when all required checks succeed.

If a provider cannot run, [restore its prerequisites](troubleshooting.md). Next, [verify one edit](verify.md).

## TanStack Intent skills

Guardian includes three skills. The global command reads them without adding dependencies to your project.

```sh
guardian skills list
guardian skills load @mwillbanks/bun-lsp-guardian#setup
guardian skills load @mwillbanks/bun-lsp-guardian#affected
guardian skills load @mwillbanks/bun-lsp-guardian#handoff
```

To give agents these commands, run `guardian skills setup` in the project root. It creates or appends to `AGENTS.md` once. It does not change your package manifest or configure an MCP client.
