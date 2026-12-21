import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConsumer, put } from "../e2e/consumer";
import { scenarios } from "../e2e/scenarios";
import { check, revision, type Evidence } from "./reference";

test("reference identity tracks consumer edits but not installed tools", () => {
  const root = mkdtempSync(join(tmpdir(), "guardian-revision-"));
  try {
    put(root, "index.ts", "export const id = 1;");
    const initial = revision(root);
    put(root, "node_modules/tool/index.js", "module.exports = 1;");
    put(root, "bun.lock", "{}");
    expect(revision(root)).toBe(initial);
    put(root, "index.ts", "export const id = 2;");
    expect(revision(root)).not.toBe(initial);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Build the independent CI manifest once, in the instrumented process.
// Each scenario mutates the same disposable consumer in declaration order.
if (process.env.GUARDIAN_REFERENCE_CAPTURE === "1") {
  let root: string;
  const manifest: Evidence[] = [];
  beforeAll(async () => {
    root = await createConsumer();
  });
  for (const [index, scenario] of scenarios.entries()) {
    test.serial("independent reference: " + scenario.name, () => {
      expect(manifest).toHaveLength(index);
      scenario.mutate(root);
      const evidence = check(root, scenario);
      expect(evidence.status).toBe(
        scenario.failed || scenario.provider ? "FAIL" : "PASS",
      );
      expect(evidence.identities.length).toBeGreaterThan(0);
      manifest.push(evidence);
    });
  }
  afterAll(async () => {
    if (root) rmSync(root, { recursive: true, force: true });
    expect(manifest).toHaveLength(scenarios.length);
    await Bun.write("coverage/reference.json", JSON.stringify(manifest));
  });
}
