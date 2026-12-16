---
name: handoff
description: Coordinate Guardian verification evidence between multiple agents using a shared owner.
---

# Guardian handoff

Start each client from the same consumer root with GUARDIAN_SHARED=1. Keep a parent client connected. Assign disjoint edits and share one verification owner. Never terminate that owner to cancel a request.

Finish related edits before verification. When host-managed verification is active, rely on it at handoff and finalization. Otherwise request missing affected evidence once with get_status, all changed files and brief true. Never promote affected PASS to workspace PASS. Report incomplete checks.

Check before handoff only if the recipient depends on verified evidence. Share ownerId, revision, generation, scope, changed paths, verdict and detail ID. Reviewers consume matching receipts without another request. Treat stale or uncertain receipts as missing. A notification alone does not prove that the recipient saw the result. The lead reconciles all changed paths and current acceptance criteria before completion.
