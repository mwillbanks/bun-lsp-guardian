---
name: affected
description: Verify saved changes with Guardian and distinguish affected checks from workspace results.
---

# Guardian affected

Finish related edits before verification. Check early only when feedback changes the next decision or a project gate requires it.
Reuse verified evidence only for current matching requirements and scope. Do not poll, reconfirm, or discover tools or skills routinely.
When host-managed verification is active, rely on it at handoff and finalization. Otherwise, when a handoff requires evidence or work ends, call get_status once with scope affected, all changed files and brief true.
The lead checks the integrated workspace only when required. Never promote affected PASS to workspace PASS. Repair failures and report incomplete checks.

Example fallback: get_status with `{"scope":"affected","files":["src/example.ts","src/example.test.ts"],"brief":true}`. Include every changed path relative to the consumer root. Preserve stricter project gates. Without MCP, use `guardian status src/cart.ts` with the actual changed paths instead. Do not run both.

Use get_details for historical failure diagnostics and get_coverage for required coverage. Reserve force_run for intentional reruns. Cancel superseded requests with notifications/cancelled and the original requestId. Unrelated workspace checks can remain pending.
