import type { generate } from "./generate";
export const session = [
  "leaf",
  "leaf",
  "shared",
  "leaf",
  "fail",
  "repair",
  "leaf",
  "coverage",
  "leaf",
  "shared",
  "config",
  "leaf",
  "fail",
  "repair",
  "leaf",
  "shared",
  "leaf",
  "coverage",
  "leaf",
  "leaf",
] as const;
export type Action = (typeof session)[number] | "burst" | "noop" | "full";
export const target = "packages/p0/leaf0.ts";
export function edit(
  fixture: ReturnType<typeof generate>,
  action: Action,
  seq: number,
) {
  const stamp = " // edit " + seq + "\n";
  if (action === "shared")
    fixture.write("shared.ts", "export const shared: number = 1;" + stamp);
  if (action === "config")
    fixture.write(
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
      }) +
        " ".repeat((seq % 2) + 1) +
        "\n" +
        stamp,
    );
  if (action === "burst")
    for (let i = 0; i < 4; i++)
      fixture.write(target, "export const value = 0; // " + i + "\n");
  if (["leaf", "fail", "repair", "burst"].includes(action))
    fixture.write(
      target,
      'import {shared} from "../../shared";\nexport const value: number = shared + ' +
        (action === "fail" ? 1 : 0) +
        ";" +
        stamp,
    );
}
