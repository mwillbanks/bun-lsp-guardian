---
title: Tools and settings
description: Look up tool arguments, verification states and process behavior.
---

# Tools and settings

## Tool arguments

All four tools take JSON objects. Unknown properties are invalid. Paths are nonempty strings relative to the consumer root.

| Tool           | Arguments                                                                                                      | Result                                                                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `get_status`   | Optional `scope: "affected"`, nonempty `files` array and boolean `compact`. Include files for affected checks. | Current evidence or pending work. Omit arguments with `{}` for workspace verification. |
| `get_details`  | Required nonempty string `id`                                                                                  | Historical response until eviction or restart                                          |
| `get_coverage` | Optional `files` array                                                                                         | Executable lines and test coverage                                                     |
| `force_run`    | Optional `files` array                                                                                         | Intentional rerun without reuse                                                        |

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
