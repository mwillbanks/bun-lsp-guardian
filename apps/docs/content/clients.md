---
title: Connect your editor
description: Configure a local MCP client to check the correct project.
---

# Connect your editor

Run `guardian skills load @mwillbanks/bun-lsp-guardian#setup` for the bundled client examples. [Set up agent guidance](setup.md#tanstack-intent-skills) separately.

Open the consumer root containing `package.json` and `tsconfig.json`. Install TypeScript 7 and Oxlint there. [Install Guardian](setup.md) globally. Replace `/work/project` with your project root. If your client cannot find `guardian`, use the absolute path from `command -v guardian`. Use one configuration per client.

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
