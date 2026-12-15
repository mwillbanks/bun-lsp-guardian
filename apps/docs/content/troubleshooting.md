---
title: Troubleshoot checks
description: Recover from missing providers, outdated results and selection errors.
---

# Troubleshoot checks

## A provider reports unavailable

Check the working directory, `tsconfig.json`, local TypeScript 7 and Oxlint. Restore dependencies and restart all connected clients. Request workspace status. Do not disable a provider to obtain a pass.

## No tests match

Check path spelling and test discovery. Resolve dangling links and keep linked inputs inside the workspace inventory. Empty selections cannot certify a change.

## Evidence is stale

Finish saving files. Call `get_status` again with every changed path. If an external service changed without a file edit, use `force_run` with `{}` for an intentional rerun.

## Clients disagree

Compare owner IDs, builds, environment and working directories. Reconnect compatible clients to one owner. A detail ID retrieves history, not proof of the current revision.
