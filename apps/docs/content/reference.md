---
title: Tools and settings
description: Look up tool arguments, verification states and process behavior.
---

# Tools and settings

## Tool arguments

All four tools take JSON objects. Unknown properties are invalid. Paths are nonempty strings relative to the consumer root.

| Tool           | Arguments                                                                                                                                                                              | Result                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `get_status`   | Optional `scope: "affected"`, nonempty `files` array and boolean `compact` or `brief`. Use `baseline` only with `brief` and a previous receipt URI. Include files for affected checks. | Current evidence or pending work. Omit arguments with `{}` for workspace verification. |
| `get_details`  | Required nonempty string `id`                                                                                                                                                          | Historical response until eviction or restart                                          |
| `get_coverage` | Optional `files` array                                                                                                                                                                 | Executable lines and test coverage                                                     |
| `force_run`    | Optional `files` array                                                                                                                                                                 | Intentional rerun without reuse                                                        |

Compact responses include diagnostic changes since the previous verified compact response for that selection. Large responses can return details directly.

## Status values

| Value         | Meaning                                                |
| ------------- | ------------------------------------------------------ |
| `PASS`        | All required checks for the requested scope succeeded. |
| `FAIL`        | A check confirmed an error.                            |
| `ERROR`       | Evidence is incomplete or invalid.                     |
| `UNAVAILABLE` | A required provider could not run.                     |
| `STALE`       | Inputs changed during the check.                       |
| `UNVERIFIED`  | The workspace lacks a complete verdict.                |

## Environment

- `GUARDIAN_SHARED=1` enables shared ownership on hosts with Unix sockets.
- `GUARDIAN_HERMETIC=1` enables historical reuse for deterministic, fully tracked inputs only.
- `GUARDIAN_TYPES=off` or `GUARDIAN_LINT=off` disables that provider and narrows the verdict. Neither setting qualifies a combined check.

## Process behavior

The default bridge reads newline-delimited MCP over standard input. End of input closes the client. The bridge handles `SIGINT` and `SIGTERM` by stopping and exiting with code zero. Exit codes do not convey verification results. Read the tool response instead. The `--guardian-lsp` flag selects the standalone test language server.

## Evidence subscriptions

Use `events/list` to find `guardian.evidence.changed`. Open `events/stream` for filtered changes. Use `subscriptions/listen` for resource updates. Cancel either stream with `notifications/cancelled` and the original request ID. Legacy clients pair `resources/subscribe` with `resources/unsubscribe` for the same URI.

Use project-relative Bun globs with forward slashes. For example, set `include` to `["src/**/*.ts"]` and `exclude` to `["src/generated/**"]`. Any inclusion matches. An empty inclusion list selects all paths. Exclusions take precedence. Each list accepts up to 64 patterns of 512 characters each. Avoid absolute paths and parent segments. Set `dependencies` to include affected paths. Filters select updates, not the scope of a passing result.
