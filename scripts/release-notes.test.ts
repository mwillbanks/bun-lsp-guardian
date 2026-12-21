import { describe, expect, test } from "bun:test";
import manifest from "../packages/guardian/package.json" with { type: "json" };
import {
  extractBullets,
  isValidDate,
  parseSections,
  runReleaseNotes,
} from "./release-notes";

describe("release-notes helpers", () => {
  test("validates calendar dates without throwing", () => {
    expect(isValidDate("2026-12-08")).toBe(true);
    expect(isValidDate("2026-13-01")).toBe(false);
    expect(isValidDate("2026-00-10")).toBe(false);
    expect(isValidDate("2026-02-30")).toBe(false);
    expect(isValidDate("2026-2-8")).toBe(false);
  });

  test("joins wrapped bullets and stops at headings and blank lines", () => {
    const body = [
      "### Features",
      "",
      "- First entry wraps",
      "  onto a second line.",
      "- Second entry.",
      "",
      "A paragraph after a blank line is not a bullet.",
      "",
      "### Fixes",
      "",
      "An intro paragraph is not absorbed.",
      "",
      "- Third entry.",
    ].join("\n");
    expect(extractBullets(body)).toEqual([
      "- First entry wraps onto a second line.",
      "- Second entry.",
      "- Third entry.",
    ]);
  });

  test("parses sections in order with trimmed bodies", () => {
    const sections = parseSections(
      "# Changelog\n\n## [Unreleased]\n\n- Pending.\n\n## [0.1.0] - 2026-12-08\n\n- Shipped.\n",
    );
    expect(sections.map((section) => section.heading)).toEqual([
      "[Unreleased]",
      "[0.1.0] - 2026-12-08",
    ]);
    expect(sections[1]?.body).toBe("- Shipped.");
  });
});

const version = manifest.version;
const tag = `bun-lsp-guardian-v${version}`;
const draft = "## [Unreleased]\n- Pending.\n";
const heading = `## [${version}] - 2024-02-29`;
const release = `${heading}\n- Wrapped\n  entry.\n`;
const changelog = draft + release;

function fixture({
  manifestVersion = version,
  log = changelog,
  page = log,
}: { manifestVersion?: string; log?: string; page?: string } = {}) {
  const files = new Map([
    [
      ".release-please-manifest.json",
      JSON.stringify({ "packages/guardian": manifestVersion }),
    ],
    ["packages/guardian/CHANGELOG.md", log],
    ["apps/docs/content/releases.md", page],
  ]);
  return async (path: string) => {
    const content = files.get(path);
    if (content === undefined)
      throw new Error("Unexpected release input: " + path);
    return content;
  };
}

describe("release notes command", () => {
  test("checks the current release files and permits richer docs with rewrapped bullets", async () => {
    await runReleaseNotes(["check"]);
    await runReleaseNotes(
      ["check"],
      fixture({
        page: changelog.replace(
          "- Wrapped\n  entry.",
          "Details:\n- Wrapped entry.",
        ),
      }),
    );
  });

  test.each([
    [{ manifestVersion: "other" }, "manifest version must match"],
    [{ log: release }, "CHANGELOG.md must start"],
    [{ log: draft + "## next" }, "heading must match"],
    [{ log: changelog.replace("2024", "2023") }, "invalid date"],
    [{ log: draft + heading }, "must contain entries"],
    [{ log: changelog + release }, "descending order"],
    [{ log: draft }, "Newest CHANGELOG.md release"],
    [{ page: release }, "Docs release notes must start"],
    [{ page: draft }, "must mirror every released"],
    [{ page: changelog.replace("02-29", "02-28") }, "heading must mirror"],
    [
      { page: changelog.replace("Wrapped", "Other") },
      "must include every CHANGELOG.md entry",
    ],
    [
      { page: changelog.replace("- Pending.", "") },
      "[Unreleased] must include every",
    ],
  ] as const)(
    "rejects inconsistent release files: %j",
    async (input, error) => {
      await expect(runReleaseNotes(["check"], fixture(input))).rejects.toThrow(
        error,
      );
    },
  );

  test("renders only the tagged release with its reviewed date and body", async () => {
    expect(await runReleaseNotes(["render", tag], fixture())).toBe(
      `## ${version} - 2024-02-29\n\n- Wrapped\n  entry.`,
    );
  });

  test.each([
    ["wrong-tag", changelog, "Tag does not match"],
    [tag, draft, "Add reviewed release notes"],
    [tag, changelog.replace("2024", "oops"), "heading must match"],
    [tag, draft + heading, "must not be empty"],
    [tag, changelog.replace("2024", "2023"), "invalid date"],
  ])("refuses invalid render input for %s: %s", async (name, log, error) => {
    await expect(
      runReleaseNotes(["render", name], fixture({ log })),
    ).rejects.toThrow(error);
  });

  test("rejects unknown commands", async () => {
    await expect(runReleaseNotes(["publish"])).rejects.toThrow("Usage:");
  });
});
