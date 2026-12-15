---
title: How shared verification works
description: Understand why the same saved revision matters more than a matching file name.
---

# How shared verification works

A shared owner tracks workspace files, reverse dependencies and provider sessions. Compatible clients share evidence but keep separate compact response histories. The owner waits five seconds after the last disconnect before closing.

## Invalidation

A leaf edit can select one suite. Shared setup or configuration can invalidate every suite. Verification compares the generation again before returning. An intervening save can produce `STALE` rather than a verdict about the wrong revision.

## Reuse boundaries

Hermetic reuse compares the tracked snapshot, suite set, coverage mode, runtime and environment. External services or generated inputs outside the inventory break this assumption. Leave historical reuse off in those projects. Restart clients when installed dependencies change. Local evidence does not replace independent CI.
