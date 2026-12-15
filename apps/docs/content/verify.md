---
title: Verify a change
description: Check every saved path without rerunning unrelated tests.
---

# Verify a change

1. Save the edit and collect all changed paths relative to the consumer root.
2. Call `get_status` with the following arguments. Replace the example paths with yours.

```json
{
  "scope": "affected",
  "files": ["src/math.ts", "tests/math.test.ts"],
  "compact": true
}
```

3. Compare `generation` and `verifiedGeneration`. Inspect provider states, diagnostics and `selectionReason`. Affected scope selects tests. Type and lint checks still cover the project.
4. Inspect `workspaceStatus` and `pending` separately. Affected `PASS` can coexist with workspace `FAIL` or `UNVERIFIED`.
5. [Share the result](handoff.md). Request unscoped status once when you need full verification.

For a superseded request, send MCP `notifications/cancelled` with the original `requestId`. Other subscribers can keep the check alive.
