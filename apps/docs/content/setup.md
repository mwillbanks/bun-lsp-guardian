---
title: Get started
description: Install Guardian and request your first workspace result.
---

# Get started

Use Bun 1.5.0 in a trusted checkout. Guardian runs project tests, preloads and tools.

## Install globally

Install Guardian once for all your projects:

```sh
bun install -g @mwillbanks/bun-lsp-guardian
```

Run `command -v guardian` to check the executable path. Keep Bun and Guardian on your client's PATH. Install TypeScript 7 in each project. Guardian runs `bun lint --no-script` in the project root. It reads your lint configuration without running the package script.

## Connect in five minutes

The setup, diagnosis and removal commands below require the 0.2.0 preview. With 0.1.0, use [manual configuration](clients.md) instead.

1. Open the project root, not the global installation directory.
2. Preview the registration. Replace `codex` with `claude` or `opencode` for another client.
3. Apply the configuration, check the project and restart the client.

```sh
guardian setup --client codex --dry-run
guardian setup --client codex
guardian doctor
```

In the next release, run `guardian clients` to see the catalog. Run `guardian setup` to select clients interactively. Use `guardian setup --json` for discovery without changes. Use `--client all` for detected file targets or choose `--client cursor,grok,codex`. Preview with `--dry-run`. Use the same selection for removal. See [client detection and Docker profiles](clients.md#discover-clients). Add `--project` to configure only the current checkout. Choose either automatic or manual configuration, not both.

## Migrate from direct commands

Replace repeated local test, type and lint commands with one verification request after related edits. Keep independent CI. If you work outside an MCP client, use `guardian status` for workspace JSON. For an affected check, pass the changed paths together:

```sh
guardian status src/cart.ts src/cart.test.ts
```

Do not run the CLI again if your client already has matching evidence.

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

## Upgrade or roll back

Record the installed package version before upgrading. Install the new version globally and reconnect all clients from the same project root. Check the advertised tools and request workspace status again.

To roll back, replace the external completion wrapper with explicit workspace verification first. Then disable the optional plugin and cancel subscriptions. Finally, replace `brief` with `compact`. Keep all required providers enabled. If necessary, reinstall the previous package with `bun install -g @mwillbanks/bun-lsp-guardian@VERSION`. Replace `VERSION` with the recorded version. Reconnect and verify all providers.

## Remove Guardian

Use the same client and scope as setup. For a global Codex registration:

```sh
guardian remove --client codex --dry-run
guardian remove --client codex
bun remove -g @mwillbanks/bun-lsp-guardian
```

Remove other registrations before uninstalling the executable. Remove any optional plugin entry and Guardian guidance you added to the project. Restart the clients.
