---
title: Benchmark methodology
description: Compare warm edits with startup costs for native, packed and command-line checks.
---

# Benchmark methodology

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
