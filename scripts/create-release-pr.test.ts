import { describe, expect, test } from "bun:test";
import {
  authoredNotes,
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
