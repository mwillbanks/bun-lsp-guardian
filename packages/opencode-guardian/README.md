# OpenCode context pilot

This private adapter targets OpenCode 2.5.1. It is not part of the Guardian CLI. The pilot supplies a role, a local mailbox and an optional trace path. In push mode, the context hook checks the role and workspace fingerprint before adding a new receipt to an existing step. It does not open an MCP subscription or start a model turn.

In managed mode, the hook adds a PASS receipt only on the first context step of each session. Later steps can still receive new failure receipts. Tracing does not change delivery.

Keep mailbox and trace files private. Use tool calls when evidence is missing or stale. Remove the plugin entry and restart OpenCode to disable the hook and tracing. Leave the Guardian MCP server configured for normal checks.

## Gate a command from the source checkout

Run this example from the Guardian checkout:

```sh
bun packages/opencode-guardian/src/accept.ts -- opencode run "Add the requested regression test and implement the fix"
```

Use the wrapper’s exit status for acceptance. It checks the workspace only if the child succeeds and changes the workspace. An unchanged checkout exits successfully without certifying existing changes. It cannot prevent an earlier message from reaching the user. Running OpenCode directly bypasses this external gate. Keep an explicit workspace check in that workflow.
