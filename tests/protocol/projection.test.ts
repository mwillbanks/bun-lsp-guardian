import { expect, test } from "bun:test";
import { brief, projectBrief } from "../../packages/guardian/src/mcp/receipts";
import { supportedVersions } from "../../packages/guardian/src/mcp/protocol";

test("brief keeps host evidence out of both model projections", () => {
  const value = {
    status: "PASS",
    scope: "affected",
    selected: 3,
    providers: {
      tests: { state: "PASS" },
      types: { state: "PASS" },
      lint: { state: "PASS" },
    },
  };
  const evidence = {
    ...value,
    ownerId: "private-owner",
    revision: "private-revision",
    generation: 5,
    id: "historical",
  };
  const verdict = "PASS · affected · 3 suites · types/lint clean";
  for (const version of supportedVersions) {
    const result = projectBrief(version, value, evidence);
    expect(result.content).toEqual([{ type: "text", text: verdict }]);
    expect(result.structuredContent).toEqual(
      version === "2024-11-05" ? undefined : { verdict },
    );
    expect(result._meta["guardian/evidence"]).toEqual(evidence);
  }
});

test("brief identifies the first error, remaining issues and detail", () => {
  expect(
    brief({
      status: "FAIL",
      scope: "workspace",
      id: "saved",
      diagnostics: [
        { severity: "warning", message: "noise" },
        {
          severity: "error",
          server: "typescript",
          code: 2322,
          file: "a.ts",
          line: 3,
          message: "wrong type",
        },
      ],
    }),
  ).toBe(
    "FAIL · workspace · a.ts:3 typescript 2322 wrong type · +1 more · detail saved",
  );
});

test("brief reports disabled and unavailable checks without inventing counts", () => {
  expect(
    brief({
      status: "UNAVAILABLE",
      providers: {
        types: { state: "DISABLED" },
        lint: { state: "UNAVAILABLE", reason: "missing binary" },
      },
    }),
  ).toBe(
    "UNAVAILABLE · types DISABLED · lint UNAVAILABLE · missing binary · detail unavailable",
  );
});
