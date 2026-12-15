---
name: handoff
description: Coordinate Guardian verification evidence between multiple agents using a shared owner.
---

# Guardian handoff

Start each client from the same consumer root with GUARDIAN_SHARED=1. Keep a parent client connected. Assign disjoint edits and share one verification owner. Never terminate that owner to cancel a request.

Hand off ownerId, revision, generation, scope, changed paths, verdict and detail ID. Reuse current evidence without polling. After STALE, an edit, an expired ID or an uncertain handoff, request fresh get_status. Report missing providers explicitly. The parent checks the workspace once after integration.
