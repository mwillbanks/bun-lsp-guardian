import { expect, test } from "bun:test";
import { brief } from "../../packages/guardian/src/mcp/receipts";

test("brief distinguishes a verified subset from the workspace", () => {
  const text = brief({
    scope: "affected",
    status: "PASS",
    workspaceStatus: "UNVERIFIED",
    selected: 1,
    pending: 17,
  });
  expect(text).toBe(
    "PASS · affected · 1 suite · workspace UNVERIFIED · 17 pending",
  );
});
test("brief retains type failures independently of pending test counts", () => {
  const text = brief({
    status: "FAIL",
    scope: "affected",
    workspaceStatus: "FAIL",
    pending: 3,
    id: "details",
    diagnostics: [
      {
        file: "a.ts",
        line: 8,
        server: "typescript",
        code: 2345,
        message: "Argument type mismatch",
      },
    ],
  });
  expect(text).toContain("workspace FAIL · 3 pending");
  expect(text).toContain("typescript 2345 Argument type mismatch");
  expect(text).toEndWith("detail details");
});
test("brief bounds the first failure and includes its detail handle", () => {
  const text = brief({
    generation: 18,
    status: "FAIL",
    workspaceStatus: "FAIL",
    id: "abc",
    diagnostics: [{ file: "a.ts", line: 4, message: "bad ".repeat(500) }],
  });
  expect(text).toContain("a.ts:4 bad");
  expect(text).toEndWith("detail abc");
  expect(text.length).toBeLessThan(230);
});
