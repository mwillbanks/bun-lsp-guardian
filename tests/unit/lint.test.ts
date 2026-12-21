import { expect, test } from "bun:test";
import { join } from "node:path";
import { benchLintArgs } from "../../packages/benchmarks/generate";
import { lintArgs, parseLint } from "../../packages/guardian/src/lsp/lint";
import { isConfig } from "../../packages/guardian/src/workspace/inventory";

test("the independent CLI control covers the same inputs as Guardian", () => {
  expect(benchLintArgs).toEqual(lintArgs);
});

const filePath = join(process.cwd(), "sample.ts");
const message = {
  ruleId: "no-debugger",
  severity: 2,
  message: "Unexpected 'debugger' statement.",
  line: 1,
  column: 1,
};
const clean = { filePath, messages: [], errorCount: 0, warningCount: 0 };
const report = { diagnostics: [], number_of_files: 1, number_of_rules: 96 };
const warning = {
  message: "debugger statement is not allowed",
  code: "eslint(no-debugger)",
  severity: "warning",
  filename: "sample.ts",
  labels: [{ span: { line: 1, column: 1 } }],
};
const parse = (body: unknown, exit = 0) =>
  parseLint(JSON.stringify(body), exit);
test("Bun lint accepts clean, warning and failing results in both JSON dialects", () => {
  expect(parse(report).diagnostics).toEqual([]);
  expect(parse([clean]).files).toBe(1);
  expect(
    parse({ ...report, diagnostics: [warning] }).diagnostics[0],
  ).toMatchObject({
    server: "bun:lint",
    file: "sample.ts",
    severity: "warning",
    line: 1,
    column: 1,
  });
  expect(
    parse([{ ...clean, messages: [message], errorCount: 1 }], 1).diagnostics[0],
  ).toMatchObject({
    severity: "error",
    line: 1,
    column: 1,
    code: "no-debugger",
  });
  expect(
    parse({ ...report, diagnostics: [{ ...warning, severity: "error" }] }, 1)
      .diagnostics[0].severity,
  ).toBe("error");
});
test("Bun lint rejects ignored-only, truncated, malformed and inconsistent reports", () => {
  expect(() => parseLint('{"diagnostics":[', 1)).toThrow();
  expect(() => parseLint("", 2)).toThrow();
  for (const body of [
    [],
    [clean, clean],
    [{ ...clean, errorCount: 1 }],
    [
      {
        ...clean,
        warningCount: 1,
        messages: [{ severity: 1, message: "File ignored" }],
      },
    ],
    { ...report, number_of_files: 0 },
    { ...report, number_of_rules: -1 },
    { ...report, diagnostics: [{ ...warning, labels: [] }] },
    { ...report, diagnostics: [{ ...warning, severity: "error" }] },
  ])
    expect(() => parse(body)).toThrow();
  for (const code of [1, 2, 137]) expect(() => parse(report, code)).toThrow();
});
test("Bun lint config and ignore edits invalidate evidence", () => {
  for (const name of [
    "bunfig.toml",
    ".gitignore",
    ".eslintignore",
    ".eslintrc",
    ".oxlintrc.json",
    "nested/eslint.config.mts",
  ])
    expect(isConfig(name)).toBe(true);
});
