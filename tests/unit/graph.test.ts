import { expect, test } from "bun:test";
import { affected } from "../../packages/guardian/src/workspace/graph";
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
