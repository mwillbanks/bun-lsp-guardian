---
name: setup
description: Configure Guardian MCP and the Bun test LSP for Claude Code, Codex or OpenCode.
---

# Guardian setup

Launch the host from the consumer root containing tsconfig.json and package.json. Install Bun 1.5.0 and TypeScript 7 there. Guardian uses `bun lint --no-script` from the consumer root. Install Guardian globally with `bun install -g @mwillbanks/bun-lsp-guardian`. Keep Bun and Guardian on PATH. If needed, use the absolute path from `command -v guardian`. The server checks its working directory, not the package directory.

Preview registration with `guardian setup --client codex --dry-run`. Run `guardian clients` to find supported paths. Use `guardian setup --json` to list detected clients without changes. Select IDs with `--client cursor,grok` or use `--client all` for detected file targets. Use `grok-build` or `grok` to select the native Grok TOML registration. Docker uses the matching GHCR image: `guardian docker setup --profile ID --dry-run`. Mount only the intended trusted project. Apply without --dry-run, then run `guardian doctor`. Restart the client. Use either automatic registration or the manual examples below, not both.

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

Use stdio without arguments for MCP. For a standalone test language server, run `guardian --guardian-lsp`. During setup, confirm get_status reports all required providers. Do not start another validation service.

Run `guardian skills setup` to upgrade recognized guidance in AGENTS.md. If customized, manually merge the workflow below into the existing block. Preserve stricter project gates and remove per-save requests.

Finish related edits before verification. Check early only when feedback changes the next decision or a project gate requires it.
Reuse verified evidence only for current matching requirements and scope. Do not poll, reconfirm, or discover tools or skills routinely.
When host-managed verification is active, rely on it at handoff and finalization. Otherwise, when a handoff requires evidence or work ends, call get_status once with scope affected, all changed files and brief true.
The lead checks the integrated workspace only when required. Never promote affected PASS to workspace PASS. Repair failures and report incomplete checks.

Load only the needed Guardian workflow via Skills over MCP. Hosts without Skills can use Guardian CLI or TanStack Intent.
