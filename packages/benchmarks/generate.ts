import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Keep the independent control explicit. The parity test checks Guardian's scope.
export const benchLintFlags = [
  "--format=json",
  ...[
    "**/node_modules/**",
    "**/.git/**",
    "**/.next/**",
    "**/dist/**",
    "**/build/**",
    "**/coverage/**",
    "**/.turbo/**",
    "**/.bun-test-lsp/**",
    "**/.ast-mcp/**",
    "bin/benchmarks/**",
  ].flatMap((pattern) => ["--ignore-pattern", pattern]),
];
export const benchLintArgs = ["lint", "--no-script", ...benchLintFlags, "."];

export const sizes = {
  small: [5, 10],
  medium: [25, 20],
  large: [100, 20],
} as const;
export type Size = keyof typeof sizes;

export function generate(size: Size, linkModules = true) {
  const [packages, suites] = sizes[size];
  const root = mkdtempSync(join(tmpdir(), "guardian bench "));
  const write = (path: string, data: string) =>
    writeFileSync(join(root, path), data);
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  try {
    if (linkModules)
      symlinkSync(
        resolve(import.meta.dir, "../../node_modules"),
        join(root, "node_modules"),
        "dir",
      );
    populate(size, write, (dir) =>
      mkdirSync(join(root, dir), { recursive: true }),
    );
    return { root, write, cleanup, total: packages * suites };
  } catch (error) {
    cleanup();
    throw error;
  }
}

export function populate(
  size: Size,
  write: (path: string, data: string) => void,
  mkdir: (dir: string) => void,
) {
  const [packages, suites] = sizes[size];
  // Preserve historical rule severities and JSON format without a lint dependency.
  write(".oxlintrc.json", "{}");
  write(
    "package.json",
    JSON.stringify({
      private: true,
      workspaces: ["packages/*"],
      type: "module",
    }),
  );
  write(
    "tsconfig.json",
    JSON.stringify({
      compilerOptions: {
        module: "Preserve",
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: ["bun"],
      },
      include: ["packages/**/*.ts", "shared.ts"],
    }),
  );
  write("shared.ts", "export const shared: number = 1;\n");
  for (let p = 0; p < packages; p++) {
    const dir = "packages/p" + p;
    mkdir(dir);
    write(
      dir + "/package.json",
      JSON.stringify({ name: "p" + p, private: true }),
    );
    for (let s = 0; s < suites; s++) {
      write(
        dir + "/leaf" + s + ".ts",
        'import {shared} from "../../shared";\nexport const value: number = shared;\n',
      );
      write(
        dir + "/leaf" + s + ".test.ts",
        `import {test,expect} from "bun:test";
import {value} from "./leaf${s}";
test("p${p}/${s}",()=>expect(value).toBe(1));\n`,
      );
    }
  }
}
