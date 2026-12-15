// Controlled scheduling experiment, not an alternative verification endpoint.
// Single writer. Compare identical native providers and identical end fences.
import { strict as assert } from "node:assert";
import { resolve } from "node:path";
import { realpathSync } from "node:fs";
import { Session } from "../guardian/src/lsp/client";
import { snapshot } from "../guardian/src/workspace/inventory";
import { generate } from "./generate";
import { edit } from "./workloads";

const rows = [];
for (let trial = 0; trial < 4; trial++) {
  for (const parallel of trial % 2 ? [true, false] : [false, true]) {
    const f = generate("large");
    const root = realpathSync(f.root);
    const tests = new Session(
      [
        resolve(import.meta.dir, "../../bin/mcp-lsp-bridge"),
        "--guardian-lsp",
        "--bridged",
      ],
      root,
    );
    const types = new Session(
      [
        resolve(import.meta.dir, "../../bin/mcp-lsp-bridge"),
        "--guardian-types",
      ],
      root,
    );
    try {
      await Promise.all([tests.initialize(), types.initialize()]);
      let seq = 0;
      for (const action of [
        "cold",
        "leaf",
        "leaf",
        "shared",
        "leaf",
        "config",
        "leaf",
      ] as const) {
        const start = performance.now();
        if (action !== "cold") edit(f, action, ++seq);
        const evidence = tests.request<{
          status: string;
          fingerprint: string;
          executedFiles: string[];
        }>("bunTest/status");
        if (!parallel) await evidence;
        const lint = Bun.spawn(
          [
            resolve(root, "node_modules/.bin/oxlint"),
            "--format=json",
            "--ignore-pattern",
            "**/node_modules/**",
            ".",
          ],
          { cwd: root, stdout: "pipe", stderr: "inherit", timeout: 60000 },
        );
        const [result, diagnostics, code, report] = await Promise.all([
          evidence,
          types.request<unknown[]>("guardian/check"),
          lint.exited,
          new Response(lint.stdout).json(),
        ]);
        assert.equal(result.status, "PASS");
        assert.equal(
          result.executedFiles.length,
          action === "leaf" ? 1 : f.total,
        );
        assert.equal(diagnostics.length, 0);
        assert.equal(code, 0);
        assert.equal(report.diagnostics.length, 0);
        assert.ok(report.number_of_files >= 4000);
        assert.equal(result.fingerprint, snapshot(root).fingerprint);
        rows.push({ trial, parallel, action, ms: performance.now() - start });
      }
    } finally {
      tests.close();
      types.close();
      f.cleanup();
    }
  }
}
console.log(JSON.stringify(rows));
