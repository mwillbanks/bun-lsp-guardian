# Agent Verification Rules

- **Never** execute `bun test`, `tsc`, `tsrs`, or `oxlint` via bash/shell tools.
- Guardian replaces gate-runner here. Do not start a second watcher, sidecar database or parallel validation service.
- After saving a coherent edit, call Guardian `get_status` with `{"scope":"affected","files":["changed/path.ts"],"compact":true}`. Include all changed paths.
- Share one owner across cooperating agents. Reuse current evidence. Do not poll, force a repeat for reassurance, or run workspace checks after every edit.
- Inspect status, workspaceStatus, pending, generation and provider states. Retrieve existing detail with `get_details({"id":"returned-id"})`. A scoped PASS does not certify the workspace.
- Use `get_coverage` for required coverage and `force_run` only for intentional reruns. Ask the parent agent to complete workspace verification once with unscoped `get_status` when required.
- Hand off the ownerId, revision, generation, scope, changed paths, verdict and detail ID. Treat details as historical, not fresh verification.
- Keep a parent client connected. Request fresh status after STALE, an intervening edit, an expired ID or an uncertain handoff.
- Cancel superseded requests with MCP notifications/cancelled and the original requestId. Do not terminate the shared owner.
- Report unavailable or incomplete checks; never infer a pass.

## Guardian skills

Use `bun run intent list` to discover installed skills. Load the relevant skill before configuring Guardian, checking edits or sharing verification results:

- `bun run intent load @mwillbanks/bun-lsp-guardian#setup`
- `bun run intent load @mwillbanks/bun-lsp-guardian#affected`
- `bun run intent load @mwillbanks/bun-lsp-guardian#handoff`
