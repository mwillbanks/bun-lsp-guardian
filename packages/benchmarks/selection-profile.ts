import { strict as assert } from "node:assert";
import { appendFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { connect } from "../../tests/integration/mcp-client";
import { generate } from "./generate";
import { target } from "./workloads";

// Independent module-load ledger. The log isn't a dependency of the suites.
const hermetic = process.argv.includes("--hermetic");
for (const native of [true, false]) {
  const f = generate("large");
  try {
    const files = [
      ...new Bun.Glob("packages/**/*.test.ts").scanSync({ cwd: f.root }),
    ].sort();
    assert.equal(files.length, 2000);
    const ledger = join(f.root, "loaded.log");
    f.write("loaded.log", "");
    for (const file of files)
      appendFileSync(
        join(f.root, file),
        `\nimport {appendFileSync} from "node:fs"; appendFileSync("loaded.log",${JSON.stringify(file + "\n")});\n`,
      );
    const c = await connect(
      f.root,
      native
        ? [resolve(import.meta.dir, "../../bin/mcp-lsp-bridge")]
        : undefined,
      { ...process.env, GUARDIAN_HERMETIC: hermetic ? "1" : "0" },
    );
    try {
      const selected = [target.replace(".ts", ".test.ts")];
      let offset = 0;
      async function check(
        label: string,
        expected: string[],
        tool = "get_status",
        args: object = {},
      ) {
        const start = performance.now();
        const result = await c.call(tool, args);
        const wall = performance.now() - start;
        assert.equal(result.status, "PASS");
        const all = readFileSync(ledger, "utf8").trim().split("\n");
        const loaded = all.slice(offset).sort();
        offset = all.length;
        assert.deepEqual(loaded, expected);
        assert.deepEqual(result.executedFiles.sort(), expected);
        console.log({
          native,
          label,
          loads: loaded.length,
          wall: Math.round(wall),
          runner: loaded.length ? result.lastRunMs : 0,
        });
      }
      const scoped = { scope: "affected", files: [target] };
      await check("cold scoped", selected, "get_status", scoped);
      await check("repeat scoped", [], "get_status", scoped);
      const second = "packages/p0/leaf1.test.ts";
      await check("second scoped", [second], "get_status", {
        scope: "affected",
        files: ["packages/p0/leaf1.ts"],
      });
      await check(
        "complete inventory",
        files.filter((file) => !selected.includes(file) && file !== second),
      );
      await check("warm unchanged", []);
      const original = readFileSync(join(f.root, target), "utf8");
      f.write(target, original + "// comment\n");
      await check("leaf", selected);
      f.write(target, original + "// comment\n");
      await check("same bytes", []);
      f.write(target, original);
      await check("restore", hermetic ? [] : selected);
      await check("coverage", selected, "get_coverage", { files: [target] });
      await check("repeat coverage", hermetic ? [] : selected, "get_coverage", {
        files: [target],
      });
      await check("forced bypass", selected, "force_run", { files: [target] });
      f.write(
        "shared.ts",
        "export const shared: number = 1; // shared comment\n",
      );
      await check("shared", files);
      f.write(
        "tsconfig.json",
        readFileSync(join(f.root, "tsconfig.json"), "utf8") + "\n",
      );
      await check("config whitespace", files);
    } finally {
      await c.close();
    }
  } finally {
    f.cleanup();
  }
}
