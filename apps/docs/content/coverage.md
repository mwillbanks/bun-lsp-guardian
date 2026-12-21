---
title: Check coverage
description: Find untested lines and distinguish consumer coverage from the Guardian release gate.
---

# Check coverage

## Measure a consumer

Call `get_coverage` with `{"files":["src/math.ts"]}`. A source path selects its consumers. A test path selects that suite. Use `{}` for all tests.

Inspect uncovered executable lines and suite results. Missing measurements do not mean full coverage. Add a case for each missing behavior, save and request coverage again.

## Check Guardian itself

From the Guardian source fixture, run `bun run test:coverage`. The gate runs protocol tests in a separate process. It merges both reports by source path and line. For each file, it takes the larger function count instead of adding overlapping hits. It compares the production module inventory with the coverage report. Missing evidence fails the gate. Lines and functions must each exceed 95% before rounding. Fixtures, benchmark programs and documentation do not count toward the runtime totals.

## Compare project reports

The runtime check also requires records for the OpenCode plugin and acceptance command. These records do not change the Guardian threshold. The project check requires at least 95% of measured lines across every uploaded source, including tooling and fixtures.

The inventory lists missing tooling separately. It checks packages, apps and scripts outside test suites. It labels declarations, generated bundles and modules with no executable output. It adds no line counts for absent records.

Download the coverage inventory and LCOV artifacts from the same qualification run. Match the checkout revision to the Codecov report. Compare unique source paths and line numbers before comparing percentages. Codecov can merge other uploads for that revision. The local project count includes only the two reports from this run.

## Coverage after an update

An event reports a change, not the covered lines. Request `get_coverage` for the same files. Treat missing coverage as incomplete even when the affected tests pass.
