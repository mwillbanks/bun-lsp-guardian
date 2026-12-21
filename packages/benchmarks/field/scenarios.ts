import type { Size } from "../generate";
import { populate } from "../generate";
import { target } from "../workloads";
import type { Scenario } from "./contract";
export const scenarios: Record<
  Scenario,
  { size: Size; issue: string; reviewerIssue?: string }
> = {
  leaf: {
    size: "large",
    issue:
      "Make p0 leaf0 return shared plus one. Update its expectation. Preserve all other leaves.",
  },
  assertion: {
    size: "small",
    issue:
      "Reproduce the p0 leaf0 failure, then repair its implementation without modifying tests.",
  },
  transitive: {
    size: "large",
    issue:
      "Restore the shared export to one. Keep all downstream tests unchanged and passing.",
  },
  diagnostics: {
    size: "medium",
    issue:
      "Find and correct the type and lint errors without changing the public numeric exports or suppressing checks.",
  },
  coverage: {
    size: "small",
    issue:
      "Add a regression test for the uncovered classify branch in p0 leaf0. Do not change production code.",
  },
  concurrent: {
    size: "medium",
    issue:
      "Change p0 leaf0 to shared plus one and update its test. Coordinate with the reviewer so the two updated leaves sum to five.",
    reviewerIssue:
      "Change p1 leaf0 to shared plus two and update its test while the editor works on p0.",
  },
  handoff: {
    size: "large",
    issue:
      "Change p0 leaf0 to shared plus one and update its test. Ask for review before final signoff.",
    reviewerIssue:
      "After reviewing the first change, request a correction to shared plus two. Review the corrected revision with the lead.",
  },
};
export function sources(scenario: Scenario) {
  const files = new Map<string, string>();
  const write = (path: string, data: string) => {
    files.set(path, data);
  };
  populate(scenarios[scenario].size, write, () => {});
  const source = files.get(target)!;
  if (scenario === "assertion")
    write(target, source.replace("= shared;", "= shared + 1;"));
  if (scenario === "transitive")
    write("shared.ts", "export const shared: number = 0;\n");
  if (scenario === "diagnostics") {
    write(target, source.replace(": number", ": string"));
    write("packages/p1/leaf0.ts", source + "debugger;\n");
    write(
      ".oxlintrc.json",
      JSON.stringify({
        rules: { "no-debugger": "error" },
        ignorePatterns: ["**/node_modules/**"],
      }),
    );
  }
  if (scenario === "coverage") {
    write(
      target,
      source +
        'export const classify = (n: number) => n < 0 ? "negative" : "other";\n',
    );
    const test = target.replace(".ts", ".test.ts");
    write(
      test,
      files.get(test)!.replace("{value}", "{value,classify}") +
        'test("zero",()=>expect(classify(0)).toBe("other"));\n',
    );
  }
  // Keep instrumentation identical across arms and inert during blind grading.
  for (const [path, source] of files) {
    if (path.endsWith(".test.ts"))
      write(
        path,
        source +
          `import {appendFileSync,existsSync} from "node:fs";\nconst marker=import.meta.dir+"/../../node_modules/.field-loads";\nif (existsSync(marker)) appendFileSync(marker, JSON.stringify([process.env.FIELD_RUN??String(process.pid),"${path}"])+"\\n");\n`,
      );
  }
  return files;
}
