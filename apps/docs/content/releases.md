---
title: Release notes
description: Check distribution status before installing Guardian.
---

# Release notes

## [Unreleased]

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
