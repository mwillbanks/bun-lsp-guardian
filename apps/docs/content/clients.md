---
title: Connect your editor
description: Configure a local MCP client to check the correct project.
---

# Connect your editor

## Discover clients

The following commands require a build newer than 0.2.0. Guardian ships a local [client catalog](https://github.com/mwillbanks/bun-lsp-guardian/blob/main/packages/guardian/src/cli/clients.toml) based on [API Commons](https://install.apicommons.org/clients.json). Setup does not download or execute remote instructions.

```sh
guardian clients
guardian setup
guardian setup --client all --dry-run
guardian setup --client cursor,grok --client codex
guardian remove --client cursor,grok --dry-run
```

In a terminal, use `guardian setup --dry-run` to preview the menu. Use the arrow keys to navigate, Space to toggle a target, A to toggle all and Q to cancel. Press Enter to continue. Run without `--dry-run` to apply your selection. Docker profiles start unselected. Select a profile to mount the current project read-only.

For automation, use `guardian setup --json` to list detected clients. The installer also uses JSON when `AI=1` or when input or output is not a terminal. Specify `--client` to install file registrations without the menu.

Detection checks executables, known configuration files and macOS app bundles. Explicit names work without detection. Use `grok` or `grok-build` to select the native Grok TOML configuration. Use `cursor` to select Cursor JSON. Select one scope per client. Guardian skips matching registrations, including those with extra environment variables or client preferences. It leaves aliases, duplicates and registrations in another scope untouched.

Setup installs missing entries first. For each different registration, choose **skip**, **migrate** when available, or **replace**. Migration preserves extra settings and updates recognized Guardian commands or shared mode. Replacement resets only the Guardian entry. Press Enter to skip. Without a terminal, setup skips conflicts unless you specify `--existing migrate`, `--existing replace` or `--existing skip`. Use `--dry-run` to preview decisions without prompts or writes. An unsupported migration never becomes a replacement.

Review manual entries in the linked client documentation. Remote-only clients cannot start Guardian over standard input.

## Docker MCP Toolkit

Guardian selects `ghcr.io/mwillbanks/bun-lsp-guardian:<version>` using the installed CLI version. The release workflow builds Linux images for AMD64 and ARM64 from the verified npm archive. The image includes Bun and TypeScript. Use `--image` only to test a local build or use a mirror.

Run setup from a trusted project with Linux-compatible dependencies. The gateway mounts this directory read-only at `/workspace`. Tests that write inside the tree need a different setup. Use a separate profile per workspace. Create a profile if needed, then select it in `guardian setup` or specify its ID:

```sh
docker mcp profile create --name guardian-dev --id guardian-dev
guardian docker setup --profile guardian-dev --dry-run
guardian docker setup --profile guardian-dev
MCP_GATEWAY_DOCKER_BIND_ALLOWED_PATHS="$PWD" docker mcp gateway run --profile guardian-dev --dry-run
```

Check for four Guardian tools. Connect the client to the same gateway command without `--dry-run`. Limit the read-only allowlist to this trusted directory. Avoid configuring direct and gateway access for the same project. To detach Guardian, run `guardian docker remove --profile guardian-dev` from the same directory. This leaves the profile and image intact.

## Manual configuration

Run `guardian skills load @mwillbanks/bun-lsp-guardian#setup` for the bundled client examples. [Set up agent guidance](setup.md#tanstack-intent-skills) separately.

Open the consumer root containing `package.json` and `tsconfig.json`. Install TypeScript 7 there. [Install Guardian](setup.md) globally. Replace `/work/project` with your project root. If your client cannot find `guardian`, use the absolute path from `command -v guardian`. Use one configuration per client.

## Claude Code

Add this to `.mcp.json`:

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

## Codex

Add this to `.codex/config.toml`:

```toml
[mcp_servers.guardian]
command = "guardian"
cwd = "/work/project"
env = { GUARDIAN_SHARED = "1" }
```

## OpenCode

Add this to `opencode.json`:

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

Restart the client and request `get_status` with `{}`. Confirm the result describes the consumer workspace. For standalone test LSP instead of MCP, append `--guardian-lsp` to the executable command.

## Optional OpenCode integration

The 0.2.0 package includes an external acceptance command. Use it for a command that changes files:

```sh
guardian-accept -- opencode run "Fix the cart total and add a regression test"
```

Check the wrapper exit status, not an earlier chat message. It propagates child failures and verifies changed inputs after a successful command. A successful unchanged command does not certify existing edits. Keep an explicit final workspace check when required.

The optional plugin shortens recognized catalogs. It does not enable the research mailbox, start model turns or gate completion. To resolve it from a project, install the package there as a development dependency:

```sh
bun add -d @mwillbanks/bun-lsp-guardian
```

Use the package export `@mwillbanks/bun-lsp-guardian/opencode` from a local plugin module. Alternatively, merge this entry into `OPENCODE_CONFIG_CONTENT`. Replace `/work/project` with the absolute project path. Point `package` at the adapter directory, not its entry file. Preserve any existing plugins.

```json
{
  "plugins": [
    {
      "package": "/work/project/node_modules/@mwillbanks/bun-lsp-guardian/adapter",
      "options": { "mode": "project" }
    }
  ]
}
```

Restart OpenCode after changes. Standard MCP setup does not require a project dependency.

## Client evidence

Evidence date: 2026-12-15. The protocol tests exercise the server. They do not establish editor support.

| Client                | Discovery                                                     | Brief                    | Resources              | Event push                  | Skills       | Tasks     | Adapter and fallback                                        |
| --------------------- | ------------------------------------------------------------- | ------------------------ | ---------------------- | --------------------------- | ------------ | --------- | ----------------------------------------------------------- |
| Protocol tests        | `server/discover` 2026-07-28                                  | Text and structured data | Read and listen        | Filtered stream             | List and get | Extension | No adapter. Use tools.                                      |
| Legacy protocol tests | `initialize` 2024-11-05, 2025-03-26, 2025-06-18 or 2025-11-25 | Text                     | URI subscriptions      | Resource updates only       | Use CLI      | Use tools | No adapter. Use compact status.                             |
| OpenCode 2.5.1        | Live tool calls                                               | Brief requested          | Unknown                | Native subscription unknown | CLI fallback | Unknown   | Installed plugin shortened discovery. Use tools for status. |
| Claude Code 2.1.341   | Four tools connected                                          | Unknown                  | Unknown                | Unknown                     | CLI fallback | Unknown   | Use tools.                                                  |
| Codex CLI 0.175.0     | Four tools listed                                             | Text and structured data | Three listed, one read | Unknown                     | CLI fallback | Unknown   | Use tools.                                                  |

The client probes used isolated profiles without model turns. Claude Code reported four connected tools through `mcp_status`. The experimental Codex app server called `get_status` on a disposable Bun project. It returned a workspace pass for 2,000 suites. It also read the affected skill as a resource. Neither probe establishes automatic skill activation or notification delivery to a model.

A separate OpenCode loopback test loaded the adapter from an installed tarball. A fixture requested the Guardian catalog. The next request contained 210 characters with the plugin and 960 without it. This measures one catalog, not session tokens.

The OpenCode pilot uses a local mailbox on an existing model step. This does not establish native MCP event delivery. Remove the plugin entry and restart OpenCode to disable it. Keep the MCP configuration above.

## Completion and recovery

The OpenCode wrapper checks acceptance outside the client. No native completion hook is confirmed for any listed client. Resource discovery does not prove a read. Skill listing does not prove loading. Treat unobserved recovery as unknown. After a failure, save the repair and request current status for the original scope.
