# Developer checks

Use Bun 1.5.0 and Git. Review the project tools before trusting the checkout.
Run the following commands in the repository root:

```sh
mise install
bun install --frozen-lockfile
vale sync
bun run hooks:install
bun run hooks:test
```

Activate mise or use `mise exec --` to expose its tools on PATH.
The installer leaves unrelated hooks intact. Revet downloads its scanner binaries on demand.
The integration test uses a disposable repository and local Git operations only.

## What runs

- **Commit message:** commitlint checks Conventional Commits.
- **Before commit:** Bun checks staged formatting, lint and project types in a temporary checkout of the index. Vale checks staged Markdown and MDX. Revet checks staged secrets. No step restages files.
- **Before push:** hk supplies the outgoing refs. Push one branch at a time. The hook rejects ambiguous ranges. Bun lints the outgoing snapshot, including initial pushes, deletions and config-only changes. The hook selects tests by reverse imports in that snapshot, including colocated and integration tests. It adds conservative consumers when a known mapping exists. Initial pushes, unmapped changes, deletions, and configuration changes run unfiltered test discovery. Revet checks changed code in a snapshot of the outgoing commit.

The custom `bun-lint` check calls `bun run lint` for packages, tests and scripts. The empty `.oxlintrc.json` preserves the previous rule severities with Bun’s built-in linter. No separate lint package is needed.

Keep workspace dependencies current. Snapshots reuse installed packages.
A missing range or failed tool is not a successful check.

## CI

Run these commands after installing dependencies and Vale styles:

```sh
hk check --all
hk run pre-push --profile security --from-ref "$BASE" --to-ref "$HEAD_SHA" --no-fail-fast
bun run commitlint --from "$BASE" --to "$HEAD_SHA"
```

Use the merge base and pull request head, or the push event's before and after commits.
The security profile adds commit-range secret scanning. For main or missing history, run full tests and scans:

```sh
bun run test
hk check --all --profile security --step secrets --step code --step deps --no-fail-fast
```

Collect each report from `.revet/sarif/` even on failure.

## Agents

Review `hk agent instructions --target codex` for suggested instructions.
Optionally configure a separate stdio server with `hk mcp --root /absolute/project/path`.
This server exposes hook checks. It does not replace Guardian or its shared verification owner.
