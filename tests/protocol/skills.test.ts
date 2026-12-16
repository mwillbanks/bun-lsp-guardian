import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { skillCatalog } from "../../packages/guardian/src/intent";
import { skillRequest } from "../../packages/guardian/src/mcp/skills";

test("Skill pages and exact URI reads preserve packaged Markdown bytes", () => {
  const entries = skillCatalog();
  const first = skillRequest("skills/list", {});
  expect(first).toMatchObject({
    resultType: "complete",
    ttlMs: 300000,
    cacheScope: "public",
    skills: entries.slice(0, 2),
  });
  expect(
    skillRequest("skills/list", { cursor: first?.nextCursor })?.skills,
  ).toEqual(entries.slice(2));
  for (const entry of entries) {
    const {
      uri,
      frontmatter: { name },
    } = entry;
    const bytes = readFileSync(
      new URL(
        "../../packages/guardian/skills/" + name + "/SKILL.md",
        import.meta.url,
      ),
    );
    expect(bytes.at(-1)).toBe(10);
    expect(entry.resources).toEqual([
      {
        uri,
        size: bytes.length,
        digest: "sha256:" + createHash("sha256").update(bytes).digest("hex"),
      },
    ]);
    expect(skillRequest("skills/get", { uri })?.skill).toEqual(entry);
    expect(skillRequest("resources/read", { uri })?.contents).toEqual([
      { uri, mimeType: "text/markdown", text: bytes.toString() },
    ]);
    expect(
      skillRequest("resources/directory/read", { uri: uri.slice(0, -9) })
        ?.resources,
    ).toEqual([{ uri, name: "SKILL.md", mimeType: "text/markdown" }]);
  }
  const uri = "skill://guardian";
  const dirs = skillRequest("resources/directory/read", { uri });
  expect(dirs?.resources).toHaveLength(2);
  expect(
    skillRequest("resources/directory/read", { uri, cursor: dirs?.nextCursor })
      ?.resources,
  ).toHaveLength(1);
  for (const method of [
    "skills/get",
    "resources/read",
    "resources/directory/read",
  ])
    expect(() => skillRequest(method, { uri: "file:///AGENTS.md" })).toThrow(
      RangeError,
    );
  expect(() =>
    skillRequest("skills/list", { cursor: dirs?.nextCursor }),
  ).toThrow(RangeError);
});
