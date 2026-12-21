# Contribute to Guardian

Follow the [developer checks](HOOKS.md) to install the tools and Git hooks.
Use Conventional Commits. Include regression tests for behavior changes.
Keep independent reference results separate from Guardian output.

Run these checks before a pull request:

```sh
hk check --all
bun run typecheck
bun run lint
bun run test:coverage
bun run skills:check
bun run reference > reference.json
bun run build
bun run qualify
bun run qualify:native
bun run pack:check
GUARDIAN_DOCS_BASE=/bun-lsp-guardian/ bun run docs:build
GUARDIAN_DOCS_BASE=/bun-lsp-guardian/ bun run docs:verify
```

Runtime lines and functions must each exceed 95% coverage.
Use the Guardian qualification workflow to run benchmark controls manually.
Forks retain scanner reports as artifacts without write access.

## Check the squash commit before merging

Pull request checks validate the branch commits. The release workflow checks
the new squash commit on `main`. Validate the exact title and body you plan
to submit, including any text GitHub generates. Keep each body line at
100 characters or fewer. Use a blank line between the title and body.

```sh
bun run commitlint <<'COMMIT'
fix: restore verification after a worker restart

Resume active watches without reusing results from the previous worker.
COMMIT
```

## Compare native builds

Run `bun run build --profile bytecode` for the release binary or `bun run build --profile aot` for the trimmed candidate.
Use `--target bun-darwin-arm64` or the matching Linux or macOS architecture. The default is the host.
Both builds use Bun 1.5 or later from PATH for tests and lint.
AOT runs its embedded TypeScript provider with that Bun to load the project's matching TypeScript API.
The executable ignores workspace dotenv and Bun startup hooks. The test process uses the project's normal settings.

For example, on Apple Silicon run `bun run pack:check --output bin/guardian.tgz` and
`bun tests/protocol/profiles.ts bun-darwin-arm64 darwin-arm64 bin/guardian.tgz`.
Inspect `bin/profiles/darwin-arm64` for compiler reports and same-host measurements.
Compare cold and warm checks, startup through discovery, repeated discovery, four concurrent requests, reuse and bridge peak RSS.
Treat compiler ranks as investigation leads, not measured function times. Only bytecode enters release checksums.

## Qualify local agents and roll back

After packaging and building each profile, run `bun run qualify:hosts` for bytecode.
Repeat with `--profile aot-untrimmed` and `--profile aot`.
The opt-in gate uses disposable client homes, a temporary consumer and a loopback response fixture.
It does not use a model or existing credentials. Missing clients report `unverified`.
Compare failures per attempted operation in the JSON output. A tool and its envelope count once.
Exclude cancellations and keep unknown client labels.

On December 21, 2026, the macOS arm64 run recorded these results **per profile** across all three builds:

| Local client        | MCP version | Failures / attempts | Observed behavior                                                                            |
| ------------------- | ----------- | ------------------- | -------------------------------------------------------------------------------------------- |
| Codex 0.179.0       | 2026-07-28  | 0 / 10              | Discovery, templates, affected status, details and workspace status                          |
| Claude Code 2.1.353 | 2026-07-28  | 0 / 2               | Discovery and tool listing                                                                   |
| Grok 1.0.98         | 2025-11-25  | 0 / 2               | Initialization and tool listing under the Guardian registration.                             |
| OpenCode 2.5.1      | 2026-07-28  | 0 / 2               | Discovery and tool listing. The plugin also delivered a scoped receipt to the local fixture. |

The native distribution gate separately replays cancellation, concurrent clients and reconnects with controlled peers.
These checks do not verify hosted clients, ChatGPT connectors or model behavior.

Keep the last known-good archive, checksum and client configuration before switching builds.
Withhold AOT on any parity failure and use the verified bytecode executable.
If lint or evidence semantics regress, roll back the complete migration in an authorized change.
Restore the matching configuration, restart clients and discard incompatible receipts.
Require a fresh workspace result with all required providers. Never disable a failing provider to obtain a pass.

## Prepare a release

Run the Release workflow manually with publication off.
Inspect the distribution artifact, package contents, release notes and checksums.
Use `sha256sum -c SHA256SUMS` after extracting the artifact.

For the first release, confirm the npm scope owner and package availability.
Protect the npm environment with reviewers and restrict deployment to main and release tags.
Configure npm trusted publishing for `mwillbanks/bun-lsp-guardian`, workflow `release.yml`, environment `npm`.
If npm requires an initial owner publication, obtain separate approval.
Publish only the verified archive from the release tag.
Do not add an npm token to GitHub.

Create the first tag `bun-lsp-guardian-v0.1.0` on the reviewed main commit.
Create a draft GitHub release with that tag and the output from `bun scripts/release-notes.ts render bun-lsp-guardian-v0.1.0`.
Run Release from that tag with publication enabled after approval.
For a manual owner publication, use the same run's distribution before approving the environment.

Set the repository variable `GUARDIAN_RELEASES` to `enabled` after bootstrap.
Allow Actions to create pull requests. Review each automated version and changelog update.
Add matching bullets under `[Unreleased]` in `packages/guardian/CHANGELOG.md` and `apps/docs/content/releases.md` on main.
Run `bun scripts/release-notes.ts check` before submitting changes.
Release Please stamps both sections and regenerates the lockfile with Bun. Review the date and reject unrelated changes.
The release workflow tests the packaged server on Linux AMD64 and ARM64 before publishing the versioned GHCR image.
On first publication, set the `bun-lsp-guardian` container package visibility to public in GitHub Packages.
The workflow checks anonymous access before npm publication. Retry the manifest job after changing visibility.
After npm publication, the workflow uploads assets and publishes the draft with the tagged changelog notes.
Run Release from the release tag with publication off to verify tagged source and notes without publishing.
Merging a release pull request triggers qualification and release on main.
Retry failed jobs in the same run to retain the original archive.
A registry integrity mismatch stops publication. Investigate it instead of replacing the archive.

Enable GitHub Pages through Actions and protect the github-pages environment.
Approve deployment only after checking the static build.
