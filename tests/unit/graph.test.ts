import { expect, test } from "bun:test";
import {
  affected,
  createIndex,
  index,
} from "../../packages/guardian/src/workspace/graph";
import { resolver } from "../../packages/guardian/src/workspace/resolver";

test("alias wildcards preserve literal replacement tokens", () => {
  const sources = new Map([
    ["tsconfig.json", '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}'],
    ["src/$&.ts", ""],
  ]);
  const { lookup } = resolver(import.meta.dir, {
    files: sources,
    sources,
    fingerprint: "",
    tests: [],
  });
  expect(lookup(import.meta.path, "@/$&")).toBe("src/$&.ts");
});

test("three isolated inputs retain exact reverse edges among 2,136 suites", () => {
  const inputs = ["infra/stack.ts", "infra/region.ts", "infra/policy.ts"];
  const tests = Array.from(
    { length: 2136 },
    (_, i) => "suite-" + i + ".test.ts",
  );
  const sources = new Map(inputs.map((id) => [id, "export {};"]));
  for (const [i, testId] of tests.entries())
    sources.set(
      testId,
      i < inputs.length ? "import './" + inputs[i] + "';" : "export {};",
    );
  const snapshot = { fingerprint: "initial", files: sources, sources, tests };
  const build = createIndex("/");
  const next = build(snapshot);
  const reference = index("/", snapshot);
  for (const [i, file] of inputs.entries()) {
    const changes = [file];
    const selected = affected({ changes, tests, next });
    expect(selected.ids).toEqual([tests[i]]);
    expect(selected.ids).toEqual(
      affected({ changes, tests, next: reference }).ids,
    );
    expect(selected.reason).toBe("reverse dependencies");
  }
  expect(affected({ changes: inputs, tests, next }).ids).toEqual(
    tests.slice(0, 3),
  );
  const config = affected({ changes: ["tsconfig.json"], tests, next });
  expect(config.reason).toContain("tsconfig.json");
  expect(config.ids).toEqual(tests);
  const dynamic = new Map(sources);
  for (const id of tests) dynamic.set(id, "import(variable);");
  const uncertain = build({
    ...snapshot,
    files: dynamic,
    sources: dynamic,
    fingerprint: "dynamic",
  });
  const fallback = affected({ changes: inputs, tests, next: uncertain });
  expect(fallback.ids).toEqual(tests);
  expect(fallback.reason).toContain("conservative fallback");
});

test("combine old and new consumers across cycles and aliases", () => {
  const tests = ["api", "web", "other"];
  const previous = {
    edges: new Map([
      ["core", ["barrel"]],
      ["barrel", ["api", "core"]],
    ]),
    uncertain: new Set<string>(),
  };
  const next = {
    edges: new Map([["core", ["web"]]]),
    uncertain: new Set<string>(),
  };
  const select = (file: string) =>
    affected({ changes: [file], previous, next, tests }).ids;
  expect(select("core")).toEqual(["api", "web"]);
  expect(select("api")).toEqual(["api"]);
  expect(select("tsconfig.json")).toEqual(tests);
  next.uncertain.add("other");
  expect(select("core")).toEqual(tests);
});
