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
After npm publication, the workflow uploads assets and publishes the draft with the tagged changelog notes.
Run Release from the release tag with publication off to verify tagged source and notes without publishing.
Merging a release pull request triggers qualification and release on main.
Retry failed jobs in the same run to retain the original archive.
A registry integrity mismatch stops publication. Investigate it instead of replacing the archive.

Enable GitHub Pages through Actions and protect the github-pages environment.
Approve deployment only after checking the static build.
