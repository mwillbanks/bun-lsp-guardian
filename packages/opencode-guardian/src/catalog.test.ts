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

test("catalog distinguishes historical details, coverage and intentional reruns", () => {
  const items = [
    ["get_details", "id: string"],
    ["get_coverage", "files?: string[]"],
    ["force_run", ""],
  ].map(([name, fields]) => ({
    path: "tools.guardian." + name,
    description: "Guardian",
    signature: "tools.guardian." + name + "({" + fields + "}): Promise<{}>",
  }));
  expect(
    projectCatalog(JSON.stringify({ items, remaining: 0, next: null })),
  ).toBe(
    "tools.guardian: get_details({id}) historical only; get_coverage({files?}); force_run() intentional rerun only",
  );
});

test("status examples follow the discovered signature", () => {
  const path = "tools.guardian.get_status";
  const describe = (fields: string) =>
    projectCatalog(
      JSON.stringify({
        items: [
          {
            path,
            description: "Check",
            signature: path + "(" + fields + "): Promise<{brief: boolean}>",
          },
        ],
        remaining: 0,
        next: null,
      }),
    );
  expect(
    describe(
      "{files?: string[], scope?: 'affected', brief?: boolean, compact?: boolean}",
    ),
  ).toBe(
    "tools.guardian: get_status({scope:'affected',files:[...],brief:true}) or omit scope and files for workspace",
  );
  expect(describe("{files?: string[], compact?: boolean}")).toContain(
    "get_status({files:[...],compact:true})",
  );
  expect(describe("{files?: string[]}")).toContain("get_status({files:[...]})");
  expect(describe(`{"files"?: string[]; 'compact'?: boolean}`)).toContain(
    "get_status({files:[...],compact:true})",
  );
  expect(describe("{notbrief?: boolean; filesExtra?: string[]}")).toBe(
    "tools.guardian: get_status()",
  );
  expect(describe("{}")).toBe("tools.guardian: get_status()");
});
