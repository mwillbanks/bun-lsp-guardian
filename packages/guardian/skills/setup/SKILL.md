---
name: setup
description: Configure Guardian MCP and the Bun test LSP for Claude Code, Codex or OpenCode.
---

# Guardian setup

Launch the host from the consumer root containing tsconfig.json and package.json. Install Bun 1.4.5, TypeScript 7 and Oxlint there. Install Guardian globally with `bun install -g @mwillbanks/bun-lsp-guardian`. Keep Bun and Guardian on PATH. If needed, use the absolute path from `command -v guardian`. The server checks its working directory, not the package directory.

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

Codex project .codex/config.toml (replace the project path):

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

Use stdio without arguments for MCP. For a standalone test language server, run `guardian --guardian-lsp`. Confirm get_status reports all required providers. Do not start another validation service.
