// Real-process qualification. Ledger markers measure executed module identities independently.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { connect } from "../../tests/integration/mcp-client";
import { generate } from "./generate";

const counts = [1, 20, 200, 2000];
const rows: Record<string, unknown>[] = [];
for (const native of [false, true]) {
  const f = generate("large");
  try {
    const files = [
      ...new Bun.Glob("packages/**/*.test.ts").scanSync({ cwd: f.root }),
    ].sort();
    const modules = files.map((p) => p.replace(".test.ts", ".ts"));
    const original = new Map<string, string>();
    for (const n of counts)
      f.write(
        "fanout-" + n + ".ts",
        "export function adjust(value: number) { return value + 0; }\n",
      );
    for (const [i, file] of files.entries()) {
      const leaf = modules[i];
      let text = readFileSync(join(f.root, leaf), "utf8");
      const dependencies = counts.filter((n) => i < n);
      text += dependencies
        .map(
          (n) =>
            "import {adjust as adjust" +
            n +
            '} from "../../fanout-' +
            n +
            '";\n',
        )
        .join("");
      text +=
        "export const result = " +
        dependencies.reduce(
          (expr, n) => "adjust" + n + "(" + expr + ")",
          "value",
        ) +
        ";\n";
      f.write(leaf, text);
      const suite = readFileSync(join(f.root, file), "utf8").replace(
        "import {value}",
        "import {result as value}",
      );
      f.write(
        file,
        suite +
          '\nimport {appendFileSync} from "node:fs"; appendFileSync("loaded.log",' +
          JSON.stringify(file + "\n") +
          ");\n",
      );
    }
    for (const n of counts)
      original.set(
        "fanout-" + n + ".ts",
        readFileSync(join(f.root, "fanout-" + n + ".ts"), "utf8"),
      );
    f.write("loaded.log", "");
    const c = await connect(
      f.root,
      native
        ? [resolve(import.meta.dir, "../../bin/mcp-lsp-bridge")]
        : undefined,
    );
    try {
      let offset = 0;
      async function check(
        action: string,
        target: string,
        expected: string[],
        allowReuse = false,
        tool = "get_status",
        scoped = true,
      ) {
        const start = performance.now();
        const r = await c.call(
          tool,
          scoped ? { files: [target], scope: "affected" } : {},
        );
        const loaded = readFileSync(join(f.root, "loaded.log"), "utf8")
          .split("\n")
          .filter(Boolean);
        const actual = loaded.slice(offset).sort();
        offset = loaded.length;
        assert.equal(r.status, "PASS", JSON.stringify(r).slice(-1500));
        assert.equal(r.verifiedGeneration, r.generation);
        assert.deepEqual([...r.executedFiles].sort(), actual);
        if (!allowReuse || actual.length) assert.deepEqual(actual, expected);
        if (scoped)
          assert.equal(
            (r.testSummary as { selected: number }).selected,
            expected.length ||
              counts.find((n) => target === "fanout-" + n + ".ts") ||
              1,
          );
        rows.push({
          native,
          action,
          target,
          ms: performance.now() - start,
          expected,
          executedFiles: actual,
          reused: r.reused ?? null,
          pending: r.pending ?? null,
          generation: r.generation,
          status: r.status,
        });
      }
      await check("cold-scoped", modules[0], [files[0]]);
      await check("cold-repeat", modules[0], [], true);
      await check(
        "workspace-completion",
        "",
        files.slice(1),
        false,
        "get_status",
        false,
      );
      for (const n of counts) {
        const target = "fanout-" + n + ".ts",
          expected = files.slice(0, n);
        f.write(
          target,
          "export function adjust(value: number) { return Math.max(value, 1); }\n",
        );
        await check("semantic-" + n, target, expected);
        await check("repeat-" + n, target, [], true);
        f.write(target, original.get(target)!);
        await check("revert-" + n, target, expected, true);
      }
      const setup =
        'import {beforeEach} from "bun:test";beforeEach(()=>{process.env.GUARDIAN_FANOUT="ready"});\n';
      f.write("setup.ts", setup);
      f.write("bunfig.toml", '[test]\npreload=["./setup.ts"]\n');
      await check("setup-config", "", files, false, "get_status", false);
      f.write("setup.ts", setup.replace('"ready"', '"changed"'));
      await check("setup-edit", "", files, false, "get_status", false);
      const config = JSON.parse(
        readFileSync(join(f.root, "tsconfig.json"), "utf8"),
      );
      config.compilerOptions.noUnusedLocals = false;
      f.write("tsconfig.json", JSON.stringify(config));
      await check("compiler-option", "", files, false, "get_status", false);
      await check("explicit-full", "", files, false, "force_run", false);
    } finally {
      await c.close();
    }
  } finally {
    f.cleanup();
  }
}
console.log(JSON.stringify({ bun: Bun.version, rows }));
