import { expect, test } from "bun:test";
import { brief } from "../../packages/guardian/src/mcp/receipts";

test("brief distinguishes a verified subset from the workspace", () => {
  const text = brief({
    scope: "affected",
    status: "PASS",
    workspaceStatus: "UNVERIFIED",
    selected: 1,
  });
  expect(text).toBe("PASS · affected · 1 suite");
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
