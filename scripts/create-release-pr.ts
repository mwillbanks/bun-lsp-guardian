import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GitHub,
  Manifest,
  registerPlugin,
  type PluginBuilder,
} from "release-please";
import { ManifestPlugin } from "release-please/build/src/plugin.js";

const changelogPath = "packages/guardian/CHANGELOG.md";
const docsPath = "apps/docs/content/releases.md";
const packagePath = "packages/guardian";
const draftHeading = "## [Unreleased]";

export function stampUnreleased(
  markdown: string,
  version: string,
  date: string,
): string {
  const draft = /^## \[Unreleased\][ \t]*\r?\n/m.exec(markdown);
  if (!draft || markdown.includes(`\n## [${version}]`)) {
    throw new Error(
      `Expected an Unreleased section and no existing ${version} heading`,
    );
  }
  const tail = markdown.slice(draft.index + draft[0].length);
  const historyStart = tail.search(/^## \[/m);
  const notes = (historyStart < 0 ? tail : tail.slice(0, historyStart)).trim();
  const history = historyStart < 0 ? "" : "\n" + tail.slice(historyStart);
  if (!/^- /m.test(notes))
    throw new Error("Add release bullets under [Unreleased]");
  const body = notes;
  return (
    markdown.slice(0, draft.index) +
    `${draftHeading}\n\n## [${version}] - ${date}\n\n${body}\n` +
    history
  );
}

export function authoredNotes(markdown: string): string {
  const draft = /^## \[Unreleased\][ \t]*\r?\n/m.exec(markdown);
  if (!draft) return "";
  const tail = markdown.slice(draft.index + draft[0].length);
  const historyStart = tail.search(/^## \[/m);
  return (historyStart < 0 ? tail : tail.slice(0, historyStart)).trim();
}

function runCommand(
  command: string[],
  options: { cwd?: string; stdin?: Buffer },
) {
  const { success, stdout, stderr } = Bun.spawnSync(command, options);
  return { success, stdout, stderr };
}

export async function generateLock(
  version: string,
  run = runCommand,
): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "guardian-release-"));
  try {
    for (const path of [
      "package.json",
      "bun.lock",
      ...new Bun.Glob("{apps,packages}/*/package.json").scanSync("."),
    ]) {
      const file = Bun.file(path);
      const content =
        path === packagePath + "/package.json"
          ? JSON.stringify({ ...(await file.json()), version })
          : await file.text();
      await Bun.write(join(cwd, path), content);
    }
    const result = run(
      [process.execPath, "install", "--lockfile-only", "--ignore-scripts"],
      { cwd },
    );
    if (!result.success) throw new Error(result.stderr.toString());
    const lock = await Bun.file(join(cwd, "bun.lock")).text();
    const expected = Bun.JSONC.parse(await Bun.file("bun.lock").text()) as {
      workspaces: Record<string, { version: string }>;
    };
    expected.workspaces[packagePath].version = version;
    if (!Bun.deepEquals(expected, Bun.JSONC.parse(lock)))
      throw new Error("Unexpected lockfile changes");
    return lock;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export function formatManifest(content: string, run = runCommand) {
  const result = run(
    [
      process.execPath,
      "fmt",
      "--no-script",
      "--stdin-filepath=.release-please-manifest.json",
    ],
    { stdin: Buffer.from(content) },
  );
  if (!result.success) throw Error(result.stderr.toString());
  return result.stdout.toString();
}

export function guardianReleaseNotes(
  date: string,
  run?: typeof runCommand,
): PluginBuilder {
  return ({ github, targetBranch, repositoryConfig, logger }) =>
    new (class extends ManifestPlugin {
      override async run(candidates: Parameters<ManifestPlugin["run"]>[0]) {
        for (const { path, pullRequest } of candidates) {
          if (path !== packagePath || !pullRequest.version) continue;

          const manifest = pullRequest.updates.find(
            (update) => update.path === ".release-please-manifest.json",
          );
          if (!manifest) throw Error("Missing release manifest update");
          const original = manifest.updater;
          manifest.updater = {
            updateContent: (content, log) =>
              formatManifest(original.updateContent(content, log), run),
          };
          const version = pullRequest.version.toString();
          const updates = [];
          let notes = "";
          for (const filePath of [changelogPath, docsPath]) {
            const { parsedContent } = await github.getFileContentsOnBranch(
              filePath,
              targetBranch,
            );
            if (filePath === changelogPath)
              notes = authoredNotes(parsedContent);
            const stamped = stampUnreleased(parsedContent, version, date);
            updates.push({
              path: filePath,
              createIfMissing: false,
              updater: {
                updateContent(previous: string | undefined) {
                  if (previous !== parsedContent) {
                    throw new Error(
                      `The release draft changed during generation: ${filePath}`,
                    );
                  }
                  return stamped;
                },
              },
            });
          }

          const current = await Bun.file("bun.lock").text();
          const lock = await generateLock(version, run);
          pullRequest.updates.push({
            path: "bun.lock",
            createIfMissing: false,
            updater: {
              updateContent(previous: string | undefined) {
                if (previous !== current)
                  throw new Error("Lockfile changed during generation");
                return lock;
              },
            },
          });
          if (notes) {
            const release = pullRequest.body.releaseData[0];
            if (release) {
              release.notes = release.notes.split("\n", 1)[0] + "\n\n" + notes;
            }
          }

          pullRequest.updates.push(...updates);
        }
        return candidates;
      }
    })(github, targetBranch, repositoryConfig, logger);
}

interface ReleaseApi {
  create: typeof GitHub.create;
  fromManifest(
    ...args: Parameters<typeof Manifest.fromManifest>
  ): Promise<Pick<Manifest, "createPullRequests">>;
  registerPlugin: typeof registerPlugin;
}

const releasePlease: ReleaseApi = {
  create: GitHub.create.bind(GitHub),
  fromManifest: Manifest.fromManifest.bind(Manifest),
  registerPlugin,
};

export async function createReleasePr(
  env: Record<string, string | undefined>,
  date: string,
  api = releasePlease,
) {
  const [owner, repo] = env.GITHUB_REPOSITORY?.split("/") ?? [];
  const token = env.GH_TOKEN;
  if (!owner || !repo || !token) {
    throw new Error("Set GITHUB_REPOSITORY and GH_TOKEN");
  }

  const github = await api.create({ owner, repo, token });
  const plugin = "guardian-release-notes";
  api.registerPlugin(plugin, guardianReleaseNotes(date));
  const manifest = await api.fromManifest(
    github,
    github.repository.defaultBranch,
    undefined,
    undefined,
    { plugins: [plugin] },
  );
  await manifest.createPullRequests();
}

if (import.meta.main)
  await createReleasePr(process.env, new Date().toISOString().slice(0, 10));
