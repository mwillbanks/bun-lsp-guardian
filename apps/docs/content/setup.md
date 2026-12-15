---
title: Get started
description: Install Guardian and request your first workspace result.
---

# Get started

Use Bun 1.4.5 in a trusted checkout. Guardian runs project tests, preloads and tools.

## Install globally

After the first npm release, install Guardian once for all your projects:

```sh
bun install -g @mwillbanks/bun-lsp-guardian
```

Run `command -v guardian` to check the executable path. Keep Bun and Guardian on your client's PATH. Install TypeScript 7 and Oxlint in each project.

## Build from source before release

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
