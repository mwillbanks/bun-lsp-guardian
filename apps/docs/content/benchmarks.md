---
title: Benchmark methodology
description: Compare warm edits with startup costs for native, packed and command-line checks.
---

# Benchmark methodology

## What did agents save?

We ran 70 paired tasks in OpenCode 2.5.1 with GPT-6.3 Astra. Each team had an editor, reviewer, verifier and lead. We compared native commands with a managed Guardian candidate. The managed host tracked edits, passed evidence between agents and checked the final revision. Installing the MCP server alone does not reproduce that workflow.

**Native teams passed 70 of 70 attempts. Managed teams passed 66 of 70.** All four misses came when a reviewer changed the requirement. Three teams lacked a qualifying lead sign-off despite passing checks. One reviewer returned no final result. We retained those attempts without retries. A passing check cannot replace a required review.

| Across 66 pairs where both teams passed |          Native |     Managed |
| --------------------------------------- | --------------: | ----------: |
| Agent time before independent grading   |       3,883.5 s |   2,849.8 s |
| Model input including cache reads       |       5,972,616 |   3,434,605 |
| Uncached input                          |       1,459,650 |   1,049,204 |
| Estimated verification output tokens    | 813,129–813,852 | 5,319–6,394 |
| Discovery tokens                        |               0 |       4,736 |
| Duplicate suite executions              |          18,365 |          12 |

Managed teams finished faster in 56 pairs and used less input in 63. Total agent time fell 26.6% and input fell 42.5% **among matched successes**. Across all attempts, native teams took 4,128.4 seconds and managed teams took 3,196.1 seconds. Those totals include unsuccessful work, not the cost of correcting it.

### Where did it help?

| Scenario          | Matched pairs | Less agent time | Less input |
| ----------------- | ------------: | --------------: | ---------: |
| Diagnostics       |            10 |           45.5% |      69.7% |
| Failing assertion |            10 |           35.8% |      39.0% |
| Concurrent edits  |            10 |           32.6% |      36.2% |
| Leaf edit         |            10 |           31.0% |      33.9% |
| Revised handoff   |             6 |            8.9% |       5.8% |
| Transitive change |            10 |            4.3% |      20.6% |
| Coverage          |            10 |            2.9% |      24.2% |

Large diagnostics dominate output savings. Excluding diagnostics, verification and discovery lower bounds fell from 10,620 to 9,107 tokens. Agent time fell 21.3% and input fell 28.6%. On revised handoffs alone, the combined lower bound **rose** from 810 to 5,142 tokens.

We ran ten repetitions per scenario on disposable Bun projects with seed 42. Independent grading checked the final revision, tests, lint, types and task requirements. The ranges reflect uncertain output attribution, not confidence intervals. Usage for the missing response remains unknown. The study used a frozen candidate before final adapter optimizations. Other workloads shared the machine. These results do not establish a general speedup or equal reliability.

## Earlier four-arm pilot

An OpenCode pilot compared native commands with managed Guardian. Six scenarios passed in both arms. The figures below sum those six pairs, not all attempts.

| Measure                                   | Native commands | Managed Guardian |
| ----------------------------------------- | --------------: | ---------------: |
| Model input tokens, including cache reads |         524,957 |          358,102 |
| Agent time before independent grading     |         337.0 s |          287.3 s |
| Verification and discovery output tokens  |          33,601 |              589 |
| Output tokens excluding diagnostics       |             505 |              244 |

Managed teams used 31.8% less model input and 14.7% less agent time in total. Four scenarios improved. Transitive checks and coverage took longer. One diagnostics task accounted for 33,096 native output tokens. A leaf edit produced 45 native output tokens versus 42 with Guardian. Output counts describe what the model received. Do not add them to provider input totals.

The pilot used OpenCode 2.5.1, GPT-6.3 Astra at low reasoning effort and four roles per team. Managed verification combined an external acceptance step, shorter responses, context delivery and different guidance. Installing the server alone does not reproduce that treatment.

All seven managed teams passed independent grading. One native team and one team in each intermediate arm missed deadlines. The pilot retained all 28 attempts. Four roles lacked final usage. Missing usage is unknown, not zero. These observations do not predict typical savings or isolate the effect of batching.

## Source fixture

On December 15, 2026, each mode started once and verified 2,000 suites. After five warmups, one session per mode measured 30 passing comment edits to `packages/p0/leaf0.ts`. Each edit selected one suite. The targeted CLI already knew the suite and ran incremental TypeScript and full lint. Installation and build time are outside the measurements.

The native executable and the installed package tarball are separate builds. The lock identifier refers to the consumer installation. The single startup observation is not a median. Warm checks exclude startup. Short sessions can favor the CLI. These measurements do not establish faster agent tasks.

## Historical comparison

An earlier experiment on the same processor and tool versions used five warmups and 30 fresh paired sessions with rotating order. Each session included startup and 20 operations. Guardian totals included client shutdown. These figures describe the earlier build, not the current warm edit trial.

| Mode         | Cold median (ms) | Leaf median / p95 (ms) | Session median / p95 (s) |
| ------------ | ---------------: | ---------------------: | -----------------------: |
| Native       |             1037 |              181 / 246 |            6.811 / 8.470 |
| Source       |             1034 |              183 / 233 |            6.639 / 8.413 |
| Targeted CLI |              676 |              374 / 474 |           9.061 / 10.316 |

The earlier model trials did not demonstrate faster task completion.

## Delivery evidence

Record discovery, stream registration, event receipt and model input separately. Match the receipt ID to the next existing model step. Count a missing trace as unknown, not as zero work. The OpenCode pilot adapter tests context delivery. A server notification alone does not prove that the model received it.

## Field controls

Matrix 3 rotates four treatments across seven scenarios: 28 teams and 112 role assignments. A uses native commands. B uses the frozen Guardian baseline with passive delivery. C changes projection and discovery. D adds managed verification, reuse, finalization and matching guidance. Compare D with C as a combined change, not a scheduling measurement. Keep earlier manifests separate.
