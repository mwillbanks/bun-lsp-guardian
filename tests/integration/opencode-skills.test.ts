import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readSkill,
  skillCatalog,
  skills,
} from "../../packages/guardian/src/intent";
import {
  SkillCache,
  type SkillSource,
} from "../../packages/guardian/src/mcp/skills";

// Offline delivery control, not a measurement of model comprehension.
test("OpenCode guidance distinguishes discovery, delivery and cached exposure", async () => {
  const root = mkdtempSync(join(tmpdir(), "guardian-control-"));
  try {
    skills(["setup"], root);
    const project = readFileSync(join(root, "AGENTS.md"), "utf8");
    const cache = new SkillCache();
    const reads: string[] = [];
    const approvals: string[] = [];
    const entry = skillCatalog().find(
      (item) => item.frontmatter.name === "affected",
    )!;
    const source: SkillSource = {
      identity: "opencode-control",
      async get() {
        return entry;
      },
      async approve(item) {
        approvals.push(item.uri);
        return true;
      },
      async read(uri) {
        reads.push(uri);
        return readSkill(uri);
      },
    };
    for (const mode of ["none", "project", "requested", "cached"]) {
      const before = reads.length;
      const guidance =
        mode === "none"
          ? ""
          : mode === "project"
            ? project
            : await cache.load(source, entry);
      expect(reads.length - before).toBe(mode === "requested" ? 1 : 0);
      if (!guidance) {
        expect(mode).toBe("none");
        continue;
      }
      if (mode !== "project")
        expect(guidance).toBe(
          skills(["load", "@mwillbanks/bun-lsp-guardian#affected"], root),
        );
      expect(guidance).not.toMatch(
        /after (?:each|every) save|per-file requests|assume (?:a )?pass/i,
      );
      expect(guidance).toContain("report incomplete checks");
      expect(guidance).toContain("Never promote affected PASS");
      expect(guidance).toContain("Do not poll, reconfirm");
      expect(guidance).toContain("Finish related edits");
      expect(guidance).toContain("call get_status once");
    }
    expect(reads).toEqual([entry.uri]);
    expect(approvals).toEqual([entry.uri]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
