import { expect, test } from "bun:test";
import { compare } from "./audit";
import type { ToolResult } from "./mcp-client";

test("independent evidence rejects false passes and dropped diagnostics", () => {
  const clean = { state: "PASS", diagnostics: [] };
  const fake = {
    status: "PASS",
    providers: { lint: clean, types: clean },
  } as unknown as ToolResult;
  expect(() => compare(fake, { status: "FAIL", diagnostics: [] })).toThrow();
  expect(() =>
    compare(fake, {
      status: "PASS",
      diagnostics: [
        {
          server: "lint",
          file: "index.ts",
          line: 1,
          column: 1,
          code: "example",
          message: "unexpected",
          severity: "warning",
        },
      ],
    }),
  ).toThrow();
  expect(() =>
    compare(fake, { status: "PASS", diagnostics: [] }),
  ).not.toThrow();
});
