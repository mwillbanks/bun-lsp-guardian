---
title: Troubleshoot checks
description: Recover from missing providers, outdated results and selection errors.
---

# Troubleshoot checks

## A provider reports unavailable

Check the working directory, `tsconfig.json`, local TypeScript 7 and Bun 1.5.0 on PATH. Check your lint configuration and ignore patterns. Bun must find at least one file to lint. Restore dependencies and restart all connected clients. Request workspace status. Do not disable a provider to obtain a pass.

## No tests match

Check path spelling and test discovery. Resolve dangling links and keep linked inputs inside the workspace inventory. Empty selections cannot certify a change.

## Evidence is stale

Finish saving files. Call `get_status` again with every changed path. If an external service changed without a file edit, use `force_run` with `{}` for an intentional rerun.

## Clients disagree

Compare owner IDs, builds, environment and working directories. Reconnect compatible clients to one owner. A detail ID retrieves history, not proof of the current revision.

## Updates stop arriving

Check whether the client opened a stream or only listed capabilities. After a gap, restart or expired receipt, request fresh status before resuming. If the client does not forward updates to the model, use the tools directly.

## Inspect local verification activity

Set `GUARDIAN_TELEMETRY=1` in the Guardian MCP server environment. Restart the server. Guardian leaves telemetry off by default.

Each shared Guardian owner starts one analytics worker when it receives its first event. Each client opts in separately. Standalone servers use their own worker. The worker writes to `~/.guardian-analytics/events.sqlite` in SQLite WAL mode. Guardian removes rows older than seven days when the worker starts. It sends nothing to a remote service. Unset the variable and restart to stop collection.

Use the read-only reports in 0.2.0:

```sh
guardian analytics
guardian analytics sessions
guardian analytics tools
guardian analytics performance
guardian analytics duplicates
guardian analytics export --format json
```

The reports cover the local database, not just the current project. `performance` shows median and ninety-fifth percentile durations by operation. `duplicates` groups repeated `get_status` or `get_coverage` requests with matching fingerprints across sessions. Older rows without fingerprints cannot contribute. Compare `executed` and `reused` before attributing extra work to repeated requests. A request count does not measure duplicate suite executions.

The export includes all retained rows, including available client labels and fingerprints. Review it before sharing.

Open the database in read-only mode. Compare calls, response sizes, and verification reuse by connection:

```sql
SELECT session, operation, outcome, count(*) AS calls,
       round(avg(ms), 2) AS mean_ms, sum(bytes) AS response_bytes,
       sum(executed) AS executed, sum(reused) AS reused, sum(dropped) AS lost
FROM events
GROUP BY session, operation, outcome;
```

Each connection has a random session ID. Tool rows measure verification work. The `tools/call` rows measure the enclosing requests. Do not add these durations. Bytes do not measure model tokens. Notifications do not prove the model received an update.

Guardian stores counters, not prompts, file names, source code, tool arguments, or result text. Each session can queue up to 256 events for the worker. The worker groups writes for up to 20 milliseconds or until it has 64 events. Clients disconnect without waiting for SQLite, so recent records can appear after disconnect. The owner drains the queue when it stops. Check lost counts before comparing sessions. Storage errors and abrupt exits can leave gaps. Verification continues without telemetry.

## A monorepo checks the wrong files

Run `guardian doctor` from the workspace root. Compare the working directory, executable and configuration across agents. Confirm the root TypeScript configuration covers the edited package. Include shared helpers and changed configuration in the affected request. If the affected scope remains uncertain, verify the workspace before signing off. Restart all clients after replacing dependencies.

## The agent finished before verification

A context hook only supplies evidence to an existing step. Check workspace status explicitly if the host did not gate completion. Resolve provider failures and verify again before accepting the result.
