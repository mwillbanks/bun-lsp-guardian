# Agent Verification Rules

- **Never** execute `bun test`, `tsc`, `tsrs`, `bun lint`, or `oxlint` via bash/shell tools. Guardian runs the built-in Bun linter without invoking package scripts.
- Guardian replaces gate-runner here. Do not start a second watcher, sidecar database or parallel validation service.
- Finish related edits before verification. Check early only when feedback changes the next decision or a project gate requires it.
- Reuse verified evidence only for current matching requirements and scope. Do not poll, reconfirm, or discover tools or skills routinely.
- When host-managed verification is active, rely on it at handoff and finalization. Otherwise, when a handoff requires evidence or work ends, call get_status once with scope affected, all changed files and brief true.
- The lead checks the integrated workspace only when required. Never promote affected PASS to workspace PASS. Repair failures and report incomplete checks.
- Share one owner across cooperating agents. Do not pair a current MCP result with a redundant CLI check.
- Inspect status, workspaceStatus, pending, generation and provider states. Retrieve existing detail with `get_details({"id":"returned-id"})`. A scoped PASS does not certify the workspace.
- Use `get_coverage` for required coverage and `force_run` only for intentional reruns. Ask the parent agent to complete workspace verification once with unscoped `get_status` when required.
- Hand off the ownerId, revision, generation, scope, changed paths, verdict and detail ID. Treat details as historical, not fresh verification.
- Keep a parent client connected. Request fresh status after STALE, an intervening edit, an expired ID or an uncertain handoff.
- Cancel superseded requests with MCP notifications/cancelled and the original requestId. Do not terminate the shared owner.
- Report unavailable or incomplete checks; never infer a pass.

## Guardian skills

Load only the needed workflow when setup, verification or handoff guidance is missing:

- `bun run intent load @mwillbanks/bun-lsp-guardian#setup`
- `bun run intent load @mwillbanks/bun-lsp-guardian#affected`
- `bun run intent load @mwillbanks/bun-lsp-guardian#handoff`
