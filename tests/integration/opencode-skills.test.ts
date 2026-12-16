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

import { Workstream } from "../../packages/guardian/src/verification/workstream";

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
    expect(reads).toEqual([]);
    const task = ["src/source.ts", "tests/source.test.ts"];
    for (const mode of ["none", "project", "requested", "cached"]) {
      const before = reads.length;
      const guidance =
        mode === "none"
          ? ""
          : mode === "project"
            ? project
            : await cache.load(source, entry);
      expect(reads.length - before).toBe(mode === "requested" ? 1 : 0);
      const batches: string[][] = [];
      const ref = { ownerId: "owner", generation: 1, inputs: "fixture" };
      const work = new Workstream(
        {
          workspace: root,
          scope: "affected",
          gates: ["types"],
          coverage: false,
          taskId: mode,
          participants: ["editor"],
          revision: "1",
        },
        {
          current: () => ref,
          async run(request) {
            batches.push(request.files);
            return { ...request, ...ref, tests: [], status: "PASS" };
          },
        },
      );
      for (const path of task) work.observe({ role: "editor", path });
      expect(batches).toEqual([]);
      for (const revision of ["1", "1"]) {
        expect((await work.finalize({ revision })).state).toBe("current");
      }
      expect(batches).toEqual([task]);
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
