# Bun LSP Guardian

Share Bun test, TypeScript and Oxlint results over MCP.

Install Guardian globally:

```sh
bun install -g @mwillbanks/bun-lsp-guardian
```

Launch the host from the consumer root containing `tsconfig.json` and `package.json`. Install Bun 1.4.5, TypeScript 7 and Oxlint there. Keep Bun and Guardian on PATH. If needed, use the absolute path from `command -v guardian`. The server checks its working directory, not the package directory.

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

## TanStack Intent skills

Guardian includes three skills. The global command reads them without adding dependencies to your project.

```sh
guardian skills list
guardian skills load @mwillbanks/bun-lsp-guardian#setup
guardian skills load @mwillbanks/bun-lsp-guardian#affected
guardian skills load @mwillbanks/bun-lsp-guardian#handoff
```

To give agents these commands, run `guardian skills setup` in the project root. It creates or appends to `AGENTS.md` once. It does not change your package manifest or configure an MCP client.
