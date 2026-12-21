import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { strict as assert } from "node:assert";
import { devDependencies } from "../../package.json";

export const api = "apps/api/index.ts";
export const core = "packages/core/index.ts";
export const shared = "packages/shared/index.ts";
export const branch = "packages/core/branch.ts";
export const units = [
  "apps/api",
  "apps/web",
  "packages/core",
  "packages/shared",
  "packages/unrelated",
];
export const tests = units.map((dir) => dir + "/index.test.ts");
export const apiSource =
  'import { value } from "@fixture/shared";\nexport const answer = value;\n';
export const sharedSource = 'export { value } from "@fixture/core";\n';
export const preload =
  'import { beforeEach } from "bun:test";\nbeforeEach(() => { process.env.GUARDIAN_FIXTURE = "ready"; });\n';
export const branchSource =
  'export function label(on: boolean) {\n  if (on) {\n    return "yes";\n  }\n  return "no";\n}\n';

export function put(root: string, name: string, text: string) {
  const path = join(root, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export async function createConsumer() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "guardian consumer ")));
  try {
    put(root, ".gitignore", "node_modules/\n");
    put(
      root,
      "package.json",
      JSON.stringify({
        name: "guardian-fixture",
        scripts: { lint: "exit 97" },
        private: true,
        workspaces: ["apps/*", "packages/*"],
        devDependencies: {
          "@types/bun": devDependencies["@types/bun"],
          typescript: devDependencies.typescript,
        },
      }),
    );
    put(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          module: "ESNext",
          moduleResolution: "bundler",
          target: "ESNext",
          types: ["bun"],
          strict: true,
          skipLibCheck: true,
          noEmit: true,
          jsx: "preserve",
          paths: { "@core": ["./packages/core/index.ts"] },
        },
      }),
    );
    put(
      root,
      ".oxlintrc.json",
      JSON.stringify({
        rules: { "no-debugger": "error", "no-console": "warn" },
      }),
    );
    put(root, "bunfig.toml", '[test]\npreload = ["./setup.ts"]\n');
    put(root, "setup.ts", preload);
    for (const [index, dir] of units.entries()) {
      const name = dir.split("/")[1];
      const dependency = ["shared", "core", "", "core", ""][index];
      const entry = name === "web" ? "index.tsx" : "index.ts";
      put(
        root,
        dir + "/package.json",
        JSON.stringify({
          name: "@fixture/" + name,
          private: true,
          version: "1.0.0",
          exports: "./" + entry,
          dependencies: dependency
            ? { ["@fixture/" + dependency]: "workspace:*" }
            : {},
        }),
      );
      put(
        root,
        dir + "/" + entry,
        [
          apiSource,
          'export { value } from "@core";\n',
          "export const value = 1;\n",
          sharedSource,
          "export const value = 1;\n",
        ][index],
      );
      const binding = name === "api" ? "answer" : "value";
      let suite =
        'import { expect, test } from "bun:test";\nimport { ' +
        binding +
        ' } from "./index";\n' +
        'test("' +
        name +
        '", () => { expect(process.env.GUARDIAN_FIXTURE).toBe("ready"); expect(' +
        binding +
        ").toBe(1); });\n";
      if (name === "core")
        suite +=
          'import { label } from "./branch";\ntest("branch", () => expect(label(true)).toMatchInlineSnapshot(\'"yes"\'));\n';
      if (name === "unrelated") {
        put(root, dir + "/mocked.ts", "export const local = 0;\n");
        suite +=
          'import { mock } from "bun:test";\ntest("private mock", async () => { mock.module("./mocked", () => ({ local: 1 })); try { expect((await import("./mocked")).local).toBe(1); } finally { mock.restore(); } });\n';
      }
      put(root, tests[index], suite);
    }
    put(root, branch, branchSource);
    // Resolve once in this temporary workspace, then materialize only from its frozen lock.
    for (const flag of ["--lockfile-only", "--frozen-lockfile"]) {
      const result = Bun.spawnSync(
        [process.execPath, "install", flag, "--ignore-scripts"],
        {
          cwd: root,
          timeout: 60_000,
        },
      );
      assert.equal(result.exitCode, 0, result.stderr.toString());
    }
    return root;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
