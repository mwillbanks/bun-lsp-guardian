import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { GitHub, ReleasePullRequest } from "release-please";
import { PullRequestBody } from "release-please/build/src/util/pull-request-body.js";
import { PullRequestTitle } from "release-please/build/src/util/pull-request-title.js";
import { Version } from "release-please/build/src/version.js";
import {
  authoredNotes,
  createReleasePr,
  generateLock,
  guardianReleaseNotes,
  formatManifest,
  stampUnreleased,
} from "./create-release-pr";

test("format release-please compact output before submitting a candidate", () => {
  const input = '{"packages/guardian":"0.2.0"}';
  expect(formatManifest(input)).toBe('{ "packages/guardian": "0.2.0" }\n');
});

const source = [
  "# Changelog",
  "",
  "Intro.",
  "",
  "## [Unreleased]",
  "",
  "### Features",
  "",
  "- New thing (#1).",
  "",
  "## [0.1.0] - 2026-12-08",
  "",
  "- Shipped.",
  "",
].join("\n");

test("always updates open release PRs when only docs notes change", async () => {
  const config = await Bun.file(
    new URL("../release-please-config.json", import.meta.url),
  ).json();
  expect(config["always-update"]).toBe(true);
});

describe("stampUnreleased", () => {
  test("replaces the placeholder with the dated version heading", () => {
    const stamped = stampUnreleased(source, "0.2.0", "2026-12-10");
    expect(stamped).toContain(
      "## [Unreleased]\n\n## [0.2.0] - 2026-12-10\n\n### Features\n\n- New thing (#1).",
    );
    expect(stamped).toContain("## [0.1.0] - 2026-12-08\n\n- Shipped.");
    expect(authoredNotes(source)).toBe("### Features\n\n- New thing (#1).");
  });

  test("fails closed without an Unreleased section or on a duplicate", () => {
    expect(() =>
      stampUnreleased("# Changelog\n", "0.2.0", "2026-12-10"),
    ).toThrow("Expected an Unreleased section");
    expect(() => stampUnreleased(source, "0.1.0", "2026-12-10")).toThrow(
      "no existing 0.1.0 heading",
    );
  });
});

test("rejects empty drafts", () => {
  expect(() =>
    stampUnreleased("## [Unreleased]\n", "0.2.0", "2026-12-10"),
  ).toThrow("Add release bullets");
});

const date = "2026-12-10";
const packagePath = "packages/guardian";
const manifestPath = ".release-please-manifest.json";
const next = "1.2.3";

function result(stdout = "", stderr = "") {
  return {
    success: !stderr,
    stdout: Buffer.from(stdout),
    stderr: Buffer.from(stderr),
  };
}

function candidate() {
  const version = Version.parse(next);
  const pullRequest: ReleasePullRequest = {
    title: PullRequestTitle.ofVersion(version),
    version,
    body: new PullRequestBody([{ notes: "Release header\nGenerated summary" }]),
    updates: [
      {
        path: manifestPath,
        createIfMissing: false,
        updater: {
          updateContent: () => JSON.stringify({ [packagePath]: next }),
        },
      },
    ],
    headRefName: "release",
    labels: [],
    draft: true,
  };
  return {
    path: packagePath,
    config: { releaseType: "node" as const },
    pullRequest,
  };
}

test("prepares guarded updates for Guardian without changing other candidates", async () => {
  const docs = source.replace("Intro.", "Documentation.");
  const github = {
    async getFileContentsOnBranch(path: string, branch: string) {
      expect(branch).toBe("main");
      return {
        sha: "sha",
        content: "",
        parsedContent: path === "apps/docs/content/releases.md" ? docs : source,
      };
    },
  } as GitHub;
  const original = await Bun.file("bun.lock").text();
  const lock = Bun.JSONC.parse(original) as {
    workspaces: Record<string, { version: string }>;
  };
  lock.workspaces[packagePath].version = next;
  const generated = JSON.stringify(lock);
  const formatted = '{ "packages/guardian": "1.2.3" }\n';
  let workspace = "";
  const plugin = guardianReleaseNotes(date, (command, { cwd, stdin }) => {
    if (command[1] === "fmt") {
      expect(command.slice(2)).toEqual([
        "--no-script",
        "--stdin-filepath=" + manifestPath,
      ]);
      expect(stdin?.toString()).toBe(JSON.stringify({ [packagePath]: next }));
      return result(formatted);
    }
    expect(command.slice(1)).toEqual([
      "install",
      "--lockfile-only",
      "--ignore-scripts",
    ]);
    if (!cwd || cwd === process.cwd())
      throw new Error("Expected an isolated install");
    workspace = cwd;
    const copy = (path: string) => readFileSync(join(cwd, path), "utf8");
    expect(copy("bun.lock")).toBe(original);
    expect(JSON.parse(copy(packagePath + "/package.json")).version).toBe(next);
    expect(copy("apps/docs/package.json")).toBe(
      readFileSync("apps/docs/package.json", "utf8"),
    );
    writeFileSync(join(cwd, "bun.lock"), generated);
    return result();
  })({
    github,
    targetBranch: "main",
    repositoryConfig: {},
    type: "guardian-release-notes",
    manifestPath,
  });
  const guardian = candidate();
  const other = { ...candidate(), path: "apps/docs" };
  const missing = candidate();
  missing.pullRequest.updates = [];
  await expect(plugin.run([missing])).rejects.toThrow(
    "Missing release manifest update",
  );
  const candidates = [other, guardian];
  expect(await plugin.run(candidates)).toBe(candidates);
  expect(existsSync(workspace)).toBe(false);
  expect(other.pullRequest.updates).toHaveLength(1);
  expect(other.pullRequest.body.releaseData[0].notes).toContain(
    "Generated summary",
  );
  expect(guardian.pullRequest.body.releaseData[0].notes).toBe(
    "Release header\n\n### Features\n\n- New thing (#1).",
  );
  const updates = new Map(
    guardian.pullRequest.updates.map(({ path, updater }) => [path, updater]),
  );
  expect(updates.get(manifestPath)!.updateContent(undefined)).toBe(formatted);
  expect(updates.get("bun.lock")!.updateContent(original)).toBe(generated);
  expect(() => updates.get("bun.lock")!.updateContent("changed")).toThrow(
    "Lockfile changed",
  );
  for (const [path, text] of [
    [packagePath + "/CHANGELOG.md", source],
    ["apps/docs/content/releases.md", docs],
  ]) {
    const updater = updates.get(path)!;
    expect(updater.updateContent(text)).toBe(stampUnreleased(text, next, date));
    expect(() => updater.updateContent("changed")).toThrow(
      "draft changed during generation: " + path,
    );
  }
});

test("rejects lockfile drift and cleans failed install workspaces", async () => {
  await expect(generateLock("9999.0.0", () => result())).rejects.toThrow(
    "Unexpected lockfile changes",
  );
  let workspace = "";
  await expect(
    generateLock(next, (_, { cwd }) => {
      workspace = cwd!;
      return result("", "install failed");
    }),
  ).rejects.toThrow("install failed");
  expect(workspace).not.toBe("");
  expect(existsSync(workspace)).toBe(false);
  expect(() => formatManifest("{}", () => result("", "fmt failed"))).toThrow(
    "fmt failed",
  );
});

test("requires credentials and creates release requests through the registered plugin", async () => {
  const calls: string[] = [];
  const github = { repository: { defaultBranch: "stable" } } as GitHub;
  const api: NonNullable<Parameters<typeof createReleasePr>[2]> = {
    async create(options) {
      expect(options).toEqual({ owner: "org", repo: "repo", token: "fixture" });
      calls.push("client");
      return github;
    },
    registerPlugin(name, builder) {
      expect(name).toBe("guardian-release-notes");
      expect(typeof builder).toBe("function");
      calls.push("register");
    },
    async fromManifest(client, branch, config, manifest, options) {
      expect(client).toBe(github);
      expect(branch).toBe("stable");
      expect([config, manifest]).toEqual([undefined, undefined]);
      expect(options?.plugins).toEqual(["guardian-release-notes"]);
      calls.push("manifest");
      return {
        async createPullRequests() {
          calls.push("requests");
          return [];
        },
      };
    },
  };
  const env = { GITHUB_REPOSITORY: "org/repo" };
  await expect(createReleasePr(env, date, api)).rejects.toThrow(
    "Set GITHUB_REPOSITORY and GH_TOKEN",
  );
  expect(calls).toEqual([]);
  await createReleasePr({ ...env, GH_TOKEN: "fixture" }, date, api);
  expect(calls).toEqual(["client", "register", "manifest", "requests"]);
});
