import { expect, test } from "bun:test";
import {
  EvidenceResources,
  resolveEvidence,
} from "../../packages/guardian/src/mcp/resources";

import { skillRequest } from "../../packages/guardian/src/mcp/skills";

test("concrete resources do not imply resource templates", () => {
  const page = skillRequest("resources/list", {})!;
  expect(page.resources).not.toEqual([]);
  expect(skillRequest("resources/templates/list", {})).toEqual({
    resultType: "complete",
    ttlMs: page.ttlMs,
    cacheScope: page.cacheScope,
    resourceTemplates: [],
  });
  expect(() =>
    skillRequest("resources/templates/list", { cursor: page.nextCursor }),
  ).toThrow("Invalid Guardian cursor");
});

const provider = { required: true, state: "PASS", generation: 1 };
const result = {
  ownerId: "owner",
  revision: "r",
  scope: "affected",
  generation: 1,
  verifiedGeneration: 1,
  status: "PASS",
  workspaceStatus: "UNVERIFIED",
  providers: { tests: provider, types: provider, lint: provider },
};
const failure = {
  ...result,
  status: "FAIL",
  providers: { ...result.providers, types: { ...provider, state: "FAIL" } },
  diagnostics: [{ file: "x", line: 1, message: "bad" }],
};
test("current evidence is fenced by identity and not by unrelated backlog", () => {
  const store = new EvidenceResources();
  const current = { ...result, id: "detail", pending: 1999 };
  const uri = store.save(current, ["src/a.ts"]).receiptUri!;
  const ref = JSON.parse(store.read(uri)!.contents[0]!.text);
  expect(resolveEvidence(current, ["./src/a.ts"], ref)).toBe("current");
  for (const change of [
    { id: "expired" },
    { ownerId: "other" },
    { workspaceId: "new" },
    { revision: "next" },
    { coverageMode: true },
  ])
    expect(resolveEvidence({ ...current, ...change }, ["src/a.ts"], ref)).toBe(
      "stale",
    );
  for (const files of [
    [],
    ["src/b.ts"],
    ["other/a.ts"],
    ["src/a.ts", "src/b.ts"],
  ])
    expect(resolveEvidence(current, files, ref)).toBe("stale");
  expect(resolveEvidence({ ...current, providers: failure.providers })).toBe(
    "unknown",
  );
  expect(resolveEvidence({ ...current, pending: true })).toBe("pending");
  expect(resolveEvidence({ ...current, status: "UNAVAILABLE" })).toBe(
    "unavailable",
  );
  expect(resolveEvidence(failure)).toBe("failed");
  expect(store.update(uri, { transition: "invalidated" })).toBe(true);
  expect(JSON.parse(store.read(uri)!.contents[0]!.text).status).toBe("STALE");
  expect(
    store.update(uri, { ...current, revision: "later" }, ["src/a.ts"]),
  ).toBe(true);
  expect(store.update("missing", current)).toBe(false);
});
test("only explicit compatible baselines can clear diagnostics", () => {
  const resources = new EvidenceResources();
  const baseline = resources.save(failure, ["a"]).receiptUri!;
  const original = JSON.parse(resources.read(baseline)!.contents[0]!.text);
  expect(resources.update(baseline, { transition: "invalidated" })).toBe(true);
  expect(
    resources.update(baseline, { ...failure, diagnostics: undefined }, ["a"]),
  ).toBe(true);
  const summary = JSON.parse(resources.read(baseline)!.contents[0]!.text);
  expect(summary).toMatchObject({
    status: "FAIL",
    diagnosticCount: null,
    summaryOnly: true,
  });
  expect(summary).not.toHaveProperty("diagnosticsUri");
  expect(resources.read(original.diagnosticsUri)!.contents[0]!.text).toContain(
    "bad",
  );
  expect(resources.save(result, ["a"]).cleared).toEqual([]);
  expect(resources.save(result, ["a"], baseline).cleared).toEqual(
    expect.arrayContaining(failure.diagnostics),
  );
  expect(resources.save(result, ["a", "b"], baseline).cleared).toEqual([]);
  for (const change of [
    { ownerId: "other" },
    { coverageMode: true },
    { providers: { tests: provider } },
    { verifiedGeneration: null },
    { generation: 2 },
  ])
    expect(
      resources.save({ ...result, ...change }, ["a"], baseline).cleared,
    ).toEqual([]);
  expect(
    resources.update(baseline, { ...result, revision: "new" }, ["a"]),
  ).toBe(true);
  expect(resources.read(baseline)?.contents[0]?.text).toContain(
    '"revision":"new"',
  );
});
test("resources are private, paginated, connection scoped and bounded", () => {
  const resources = new EvidenceResources();
  const { receiptUri, diagnosticsUri } = resources.save({
    ...failure,
    diagnostics: Array.from({ length: 51 }, (_, line) => ({ line })),
  });
  expect(new EvidenceResources().read(receiptUri!)).toBeUndefined();
  const page = resources.read(diagnosticsUri!)!;
  expect(page).toMatchObject({ ttlMs: 0, cacheScope: "private" });
  const { diagnostics, nextUri } = JSON.parse(page.contents[0]!.text);
  expect(diagnostics).toHaveLength(50);
  expect(
    JSON.parse(resources.read(nextUri)!.contents[0]!.text).diagnostics,
  ).toHaveLength(1);
  for (let i = 0; i < 16; i++) resources.save(result);
  expect(resources.read(receiptUri!)).toBeUndefined();
  expect(resources.read(nextUri)).toBeUndefined();
  expect(
    resources.save({
      ...failure,
      diagnostics: [{ message: "x".repeat(260000) }],
    }).receiptUri,
  ).toBeUndefined();
});
