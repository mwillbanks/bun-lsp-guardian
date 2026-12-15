---
title: Share a result
description: Reuse current evidence between clients without starting another watcher.
---

# Share a result

1. Set `GUARDIAN_SHARED=1` in each [client](clients.md) on macOS or Linux. Use the same build, environment and checkout.
2. Keep a parent client connected. Assign disjoint edits to workers.
3. Send the parent the `ownerId`, revision, generation, scope, changed paths, verdict and detail ID.
4. Retrieve historical diagnostics with `get_details` and `{"id":"returned-id"}`. Request fresh status after another edit, an expired ID, a stale result or an uncertain handoff.
5. Have the parent call `get_status` with `{}` after integration. Check all providers before accepting the workspace.

Do not poll, force a duplicate run or terminate the shared owner. [Learn what invalidates a result](ownership.md).
