---
title: Release notes
description: Check distribution status before installing Guardian.
---

# Release notes

## [Unreleased]

## [0.2.1] - 2026-12-21

- See test failures alongside runner errors and recover verification after a worker exits. Subscriptions keep matching edits during bursts and signal gaps when path lists exceed 512 entries.
- Discover skills without resource template errors and reconnect after interrupted requests.
- See which targets Guardian skipped and which checks remain before workspace verification.
- Run Bun’s built-in linter without invoking project scripts. Diagnose missing tools with `guardian doctor`.
- Separate discovery, transport and verification failures in local analytics.
- Run native Guardian tests with Bun from PATH and keep the smaller AOT build separate from release archives.
- Select clients and Docker profiles interactively or use JSON for automation.
- Use the matching Guardian image from GitHub Container Registry for Docker profiles.
- Skip matching registrations and choose whether to migrate or replace differing Guardian settings.
- Discover MCP clients, configure detected clients together or by name, and register Guardian in a Docker MCP profile.

## [0.2.0] - 2026-12-16

- Read analytics during brief SQLite locks and finish pending writes before worker shutdown.
- Set up Guardian for Codex, Claude Code and OpenCode. Check configuration and provider availability with `guardian doctor`.
- Verify a workstream at handoff and reuse current evidence. Use brief results, subscriptions and skill discovery with compatible clients.
- Gate an OpenCode command with the optional `guardian-accept` wrapper. Keep explicit verification when the host cannot enforce completion.
- Inspect local verification activity with opt-in SQLite analytics. Shared clients use one writer per owner.
- Use the workstream features as a developer preview. Keep independent CI checks for release decisions.

## [0.1.0] - 2026-12-15

- Share Bun test, TypeScript and Oxlint results across MCP clients.
- Run the Bun test language server independently or use the MCP bridge.
- Use setup, affected verification and handoff skills to coordinate checks.
- Run native builds on macOS and Linux with glibc on x64 and arm64.
