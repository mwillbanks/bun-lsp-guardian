---
title: Benchmark methodology
description: Compare warm edits with startup costs for native, packed and command-line checks.
---

# Benchmark methodology

## What did agents save?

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
