import { expect, test } from "bun:test";
import { projectCatalog } from "./catalog";
test("only project complete Guardian search results, not tool output or other catalogs", () => {
  const entry = {
    path: "tools.guardian.get_status",
    description: "Check",
    signature:
      "tools.guardian.get_status({ files?: Array<string>, brief?: boolean }): Promise<{}>",
  };
  const page = { items: [entry], remaining: 0, next: null };
  expect(projectCatalog(JSON.stringify(page))).toContain("brief:true");
  for (const other of [
    { ...page, next: "more" },
    { ...page, remaining: 1 },
    { ...page, items: [{ ...entry, path: "tools.other.get_status" }] },
    { ...page, error: "failure" },
    { ...page, items: [] },
  ]) {
    const text = JSON.stringify(other);
    expect(projectCatalog(text)).toBe(text);
  }
  expect(projectCatalog("diagnostic")).toBe("diagnostic");
});
