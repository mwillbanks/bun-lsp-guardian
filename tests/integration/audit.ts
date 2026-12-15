import { strict as assert } from "node:assert";
import type { ToolResult } from "./mcp-client";
import type { Evidence } from "./reference";

export function compare(
  result: ToolResult,
  expected: Pick<Evidence, "status" | "diagnostics">,
) {
  assert.equal(result.status, expected.status, JSON.stringify(result));
  const actual = ["lint", "types"].flatMap((server) =>
    result.providers[server].diagnostics.map(
      ({ file, line, column, code, message, severity }) => ({
        server,
        file,
        line,
        column,
        code,
        message,
        severity,
      }),
    ),
  );
  const normalized = (items: typeof actual) =>
    items.map((d) => JSON.stringify(d)).sort();
  assert.deepEqual(normalized(actual), normalized(expected.diagnostics));
}
