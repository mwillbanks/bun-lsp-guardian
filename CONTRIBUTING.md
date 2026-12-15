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

Replace the unreleased heading with the release date before tagging version 0.1.0.
Create the first GitHub release with tag `bun-lsp-guardian-v0.1.0` and reviewed notes.
Run Release from that tag with publication enabled after approval.
For a manual owner publication, use the same run's distribution before approving the environment.

Set the repository variable `GUARDIAN_RELEASES` to `enabled` after bootstrap.
Allow Actions to create pull requests. Review each automated version and changelog update.
Before merging, run `bun install --lockfile-only --ignore-scripts` on the release branch.
Include the updated `bun.lock` in the release pull request.
Confirm the Guardian workspace version matches the package and manifest. Reject unrelated dependency changes.
Run Release from the release tag with publication off to verify tagged source and notes without publishing.
Merging a release pull request triggers qualification and release on main.
Retry failed jobs in the same run to retain the original archive.
A registry integrity mismatch stops publication. Investigate it instead of replacing the archive.

Enable GitHub Pages through Actions and protect the github-pages environment.
Approve deployment only after checking the static build.
