# Guardian benchmark protocol

## Launch comparison

Run `bun run build`, then `bun run benchmark launch`. Use `--smoke` for 50 suites and one measured edit only.

The command packs Guardian and installs the archive with pinned tools outside the checkout. Three separate fixtures share those tools. Each starts with 2,000 suites. Startup includes the first full check but not installation or compilation. The packed and native clients stay open. The CLI starts Bun, full Oxlint and incremental TypeScript in parallel. It knows which test to run.

Each mode gets five warmups and 30 measured edits to the same leaf. The first mode rotates each round. Timing starts before the write and includes result checks. The harness rejects failures and unexpected suite selection. The JSON report includes raw milliseconds, nearest-rank percentiles and SHA-256 hashes. These passing edits do not measure developer productivity.

## Local comparison

Build once, then run `bun run benchmark small 30 --warm`, `bun run benchmark medium 30 --warm` and `bun run benchmark large 30 --warm` separately. The default is 30 measured repetitions. One repetition is useful for a smoke test, not for adoption decisions.

The harness creates a separate temporary Bun workspace for each mode and links the pinned dependencies. No consumer code enters this checkout. Each workspace has 5 × 10, 25 × 20 or 100 × 20 test files. Each suite imports one leaf that imports a shared value. Each leaf edit touches one implementation. The shared edit affects every suite.

| Mode   | Work                                                         |
| ------ | ------------------------------------------------------------ |
| full   | Source MCP, forced full-suite verification after each edit   |
| source | Source MCP, affected tests and required lint and type checks |
| native | Compiled MCP and test LSP, identical affected scope          |

Each mode starts ten fresh clients. The tenth client stays open for five warmups and 30 measured sequences. Rotate and reverse the mode order. No two timed requests overlap. Time starts before the edit and ends after the client decodes the reply. Validate status, generation, measured coverage and execution count. Abort on a mismatch. Startup includes protocol negotiation and the first verified result. Exclude install, build and fixture generation.

Each sequence includes ten leaf changes, three shared changes, two failures and repairs, one config edit and two source coverage requests. Report no-op, burst and full verification separately. All modes use identical targeted coverage. The estimated 20-edit cost adds one cold sample to each sequence, cycling through the ten starts. These are repeated observations from a warm process, **not 30 independent cold sessions**.

## Independent controls

The manual CI benchmark job runs the same harness with `--controls` (the default). This mode invokes native verification commands. Use `--warm` where direct controls are prohibited. It adds two CLI modes and creates a fresh workspace and process per trial, rotating all modes. One control uses full native checks. The other uses the known affected suite for leaf changes, all suites for shared/config changes and incremental TypeScript build information. Both run lint, tests and type checking concurrently. Both use only the matching suite for coverage. Selection in the targeted control is supplied by the fixture, not inferred from Guardian. It represents an informed operator rather than a measured existing project's workflow.

For independent runs, vsFull compares against full CLI checks. vsTargeted compares against targeted CLI checks. Local vsFull instead compares against Guardian's forced full checks. Never combine these two denominators. Never treat validation against scenario expectations as native parity.

## Evidence and decision

- Raw records: `bin/benchmarks/<size>.jsonl`. Summary: `bin/benchmarks/<size>.json`. Independent runs append `-controls` to the size before the extension. The next run replaces these paths. Regenerate the analysis with `bun packages/benchmarks/compare.ts bin/benchmarks/small.jsonl`.
- Report p50 and p95 client latency, mean decoded result bytes, executed suites, and session totals including startup. The crossover is the first edit after which cumulative cost remains lower.
- Savings = 1 − candidate total / baseline total. Use 2,000 seeded paired bootstrap samples. Local intervals describe variation within a run, not uncertainty across users or machines.
- Process snapshots estimate peak aggregate RSS, CPU time and process count. Short-lived children can escape sampling. RSS can double-count shared pages. Do not present these as exact resource totals.
- Inspect failures, unsupported checks and p95 regressions over 10%. Seek at least 25% lower median leaf latency and 15% lower session cost on medium and large fixtures. Require a positive lower interval against the fastest correct external baseline before a pilot.
- Review actual agent work separately. Use matched, isolated starting snapshots for an assertion, a transitive regression, a type error and a coverage gap. Randomize mode order. Keep the model, instructions, time budget and grader fixed. Blind-grade final changes with independent tests. Record costs, turns, completion rate and reported tokens. Without those trials, claim only verification timings.

## Revised qualification

Use `GUARDIAN_SHARED=1 bun run benchmark large 30 --controls --serial --label=ts7` for five warmups and 30 fresh sessions per mode. Repeat separately for medium. With independent controls, serial replaces the redundant forced-full MCP mode. Full native CLI remains the comprehensive baseline. The serial native comparison uses the same inventory and evidence implementation, but starts project providers after tests. Keep the host quiet. Preserve both binary hashes and use a unique label per run.

- `bun packages/benchmarks/selection-profile.ts --hermetic` asserts actual module loads for two cold subsets, a repeat, completion, restoration, coverage reuse and force bypass. Omit the flag to test the conservative default.
- `bun packages/benchmarks/fanout.ts` checks partial fan-out and real configuration changes on both distributions. Redirect its large identity ledger to a benchmark artifact.
- `bun packages/benchmarks/profile.ts 3` separates preparation, concurrent checks and the final fence. Provider durations overlap. Do not add their durations together. The independent coordinator probe also records changed import counts, metadata checks and hashed bytes.
- `bun packages/benchmarks/provider-profile.ts` compares leaf-heavy and reset-heavy traces. Use `--qualify-only` for the TSRS interruption and diagnostic parity checks without timings.
- `bun packages/benchmarks/agent-replay.ts 1` checks the harness with deterministic repairs. It does not measure productivity.
- `GUARDIAN_BENCH_MODEL=<model> bun packages/benchmarks/agent-replay.ts 10 --actor` invokes the locally authenticated Codex CLI on generated fixture material. It runs 10 randomized pairs per task and cohort. It validates proposals against known repairs and executes only trusted canonical code. The two-edit task requires an intermediate check and a second diagnosis. Use `--repair-only` to isolate it. Retain failed proposals and all grades.
- `bun packages/benchmarks/agent-metrics.ts bin/benchmarks/*-constrained-model-patch.json` summarizes those pairs. Task latency excludes persistent setup; session latency includes it. Do not mix constrained, deterministic and autonomous observations. The constrained model cannot choose tools or change scope. Its results cannot establish autonomous productivity.

## Four-client qualification

Build the native binaries first. Run from the repository root on macOS or Linux.

- `bun run benchmark team` uses four deterministic MCP clients without credentials. CI archives this control separately.
- `GUARDIAN_BENCH_MODEL=gpt-6.3-astra bun run benchmark team --actor` requires an authenticated Codex CLI and consumes model quota. Each ephemeral read-only client has a 90-second limit. The CLI disables shell execution, web search, apps, plugins, computer use, image tools, code mode and subagents before launch. A benchmark-only relay accepts only compact affected status for the specified leaf and exact detail lookups. It rejects other requests before forwarding them to a native bridge. The parent and relay use the same explicit Bun and Node search path. Keep Node installed for the Oxlint launcher. The harness rejects unexpected commands, edits, invalid status scopes and incorrect model replies. It applies only the canonical repair, never model-generated code.

Capture stdout as one JSON record. Do not pool the two modes. Both launch concurrent independent checks of a broken leaf. A third client verifies the saved repair. The fourth retrieves owner-held details (control) or evaluates the handoff (actor). A live parent remains connected across all four roles, including pauses beyond the idle timeout. Its separate detail lookup checks owner and revision continuity after signoff. This audit is counted in `parentDetailLookups`, not actor requests. A separate full native grade has no access to Guardian verdicts. Missing evidence, duplicate execution, incorrect revision transitions and failed grades fail the run.

Each generated test module reports its path to a private loopback ledger. Phase boundaries separate the two revisions from the independent grade. Compare actual loads with reported executions. Count type and lint checks from successful provider responses without reuse, not OS processes. Repeated status calls by a role and any status call after the final handoff count as avoidable. Historical detail retrieval never counts as execution. `GUARDIAN_PROFILE=1` adds owner queue wait in milliseconds, excluding transport and provider runtime.

Times are cumulative from fixture instrumentation through signoff and independent grading. Owners count distinct responding owner IDs in the new checkout. Unsuccessful launch attempts and abandoned work before module evaluation are not observable. Do not infer zero from missing counters or claim productivity gains from this exercise.

The CLI resource measurements sum direct-child CPU and report maximum individual RSS. Guardian samples the process tree. These different lower bounds do not establish comparative resource savings.
