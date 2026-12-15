import { test, expect } from "bun:test";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  symlinkSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skills } from "../../packages/guardian/src/intent";

test("Guardian loads only packaged Intent skills without project setup", () => {
  const ids = skills(["list"], ".").split("\n");
  expect(ids).toHaveLength(3);
  for (const name of ["setup", "affected", "handoff"]) {
    const id = "@mwillbanks/bun-lsp-guardian#" + name;
    expect(ids).toContain(id);
    expect(skills(["load", id], ".")).toBe(
      readFileSync(
        join(
          import.meta.dir,
          "../../packages/guardian/skills",
          name,
          "SKILL.md",
        ),
        "utf8",
      ),
    );
  }
  for (const args of [
    ["load", "other#setup"],
    ["load", "setup"],
    ["setup", "extra"],
    ["list", "extra"],
  ])
    expect(() => skills(args, ".")).toThrow();
});

test("explicit setup preserves project guidance and rejects conflicts", () => {
  const dir = mkdtempSync(join(tmpdir(), "guardian intent "));
  const path = join(dir, "AGENTS.md");
  try {
    const setup = () => skills(["setup"], dir);
    setup();
    const block = readFileSync(path, "utf8");
    expect(block).toContain(
      "guardian skills load @mwillbanks/bun-lsp-guardian#handoff",
    );
    writeFileSync(path, "Original");
    setup();
    setup();
    expect(readFileSync(path, "utf8")).toBe("Original\n\n" + block);
    writeFileSync(path, "<!-- guardian-intent -->");
    expect(setup).toThrow("modified");
    rmSync(path);
    symlinkSync("missing", path);
    expect(setup).toThrow("regular");
    expect(readdirSync(dir)).toEqual(["AGENTS.md"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
