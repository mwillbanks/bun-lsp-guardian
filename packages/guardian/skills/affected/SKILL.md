---
name: affected
description: Verify saved changes with Guardian and distinguish affected checks from workspace results.
---

# Guardian affected

Save a coherent edit. Call get_status with `{"scope":"affected","files":["src/example.ts"],"compact":true}`. Include every changed path relative to the consumer root.

Inspect status, workspaceStatus, generation, pending and provider states. Report unavailable or pending checks as incomplete. Use get_details with `{"id":"returned-id"}` for historical diagnostics. Call get_coverage for coverage evidence. Request unscoped get_status for full workspace acceptance. Never promote affected PASS to workspace PASS.

Use force_run only for an intentional rerun. Send notifications/cancelled with the original requestId to cancel a superseded request. Request fresh status after STALE or another edit.
