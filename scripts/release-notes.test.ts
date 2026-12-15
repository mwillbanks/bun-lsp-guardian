import { describe, expect, test } from "bun:test";
import { extractBullets, isValidDate, parseSections } from "./release-notes";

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
