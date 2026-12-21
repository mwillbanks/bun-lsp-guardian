// Integration-only: real filesystem symlinks and source/native provider processes.
import { strict as assert } from "node:assert";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  unlinkSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createInventory,
  snapshot,
} from "../../packages/guardian/src/workspace/inventory";
import { connect } from "../integration/mcp-client";

const repo = resolve(import.meta.dir, "../..");
for (const command of [
  [process.execPath, join(repo, "packages/guardian/mcp-lsp-bridge.ts")],
  [
    join(
      repo,
      process.argv[2] ?? "bin",
      "mcp-lsp-bridge" + (process.platform === "win32" ? ".exe" : ""),
    ),
  ],
]) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "guardian symlink ")));
  const external = realpathSync(
    mkdtempSync(join(tmpdir(), "guardian outside ")),
  );
  const put = (file: string, text: string) =>
    writeFileSync(join(root, file), text);
  let client: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    symlinkSync(join(repo, "node_modules"), join(root, "node_modules"), "dir");
    put("package.json", '{"private":true,"type":"module"}');
    put(
      "tsconfig.json",
      '{"compilerOptions":{"strict":true,"module":"Preserve","types":["bun"],"skipLibCheck":true,"noEmit":true}}',
    );
    for (const dir of ["left", "right"]) {
      mkdirSync(join(root, dir));
      put(dir + "/value.ts", "export const value: number = 1;\n");
    }
    put(
      "index.test.ts",
      'import {expect,test} from "bun:test";import {value} from "./current/value";test("redirect",()=>expect(value).toBe(1));\n',
    );
    symlinkSync("left", join(root, "current"), "dir");
    const inventory = createInventory(root),
      first = inventory.scan();
    assert.equal(first.fingerprint, snapshot(root).fingerprint);
    client = await connect(root, command);
    assert.equal((await client.call("get_status")).status, "PASS");
    unlinkSync(join(root, "current"));
    symlinkSync("right", join(root, "current"), "dir");
    const second = inventory.scan();
    assert.notEqual(second.fingerprint, first.fingerprint);
    assert.equal(second.fingerprint, snapshot(root).fingerprint);
    const retarget = await client.call("get_status");
    assert.equal(retarget.status, "PASS", JSON.stringify(retarget));
    assert.deepEqual(retarget.executedFiles, ["index.test.ts"]);
    put("right/value.ts", "export const value: number = 2;\n");
    assert.equal((await client.call("get_status")).status, "FAIL");
    put("right/value.ts", "export const value: number = 1;\n");
    assert.equal((await client.call("get_status")).status, "PASS");
    // A file alias carries its redirect independently of the target's bytes.
    put(
      "index.test.ts",
      'import {expect,test} from "bun:test";import {value} from "./selected";test("redirect",()=>expect(value).toBe(1));\n',
    );
    symlinkSync("left/value.ts", join(root, "selected.ts"), "file");
    assert.equal((await client.call("get_status")).status, "PASS");
    unlinkSync(join(root, "selected.ts"));
    symlinkSync("right/value.ts", join(root, "selected.ts"), "file");
    const fileRetarget = await client.call("get_status");
    assert.equal(fileRetarget.status, "PASS", JSON.stringify(fileRetarget));
    assert.deepEqual(fileRetarget.executedFiles, ["index.test.ts"]);
    writeFileSync(join(external, "outside.ts"), "export const x = 1;\n");
    for (const [name, target, kind] of [
      ["external.ts", join(external, "outside.ts"), "file"],
      ["external-dir", external, "dir"],
      ["missing.ts", "missing-target.ts", "file"],
    ] as const) {
      symlinkSync(target, join(root, name), kind);
      assert.throws(() => inventory.scan(), /symlink input/);
      assert.throws(() => snapshot(root), /symlink input/);
      const unsafe = await client.call("get_status");
      assert.equal(unsafe.status, "UNAVAILABLE");
      assert.equal(unsafe.verifiedGeneration, null);
      assert.deepEqual(unsafe.executedFiles, []);
      assert.equal(typeof unsafe.reason, "string");
      assert.ok(
        String(unsafe.reason).includes("symlink input: " + name),
        String(unsafe.reason),
      );
      unlinkSync(join(root, name));
    }
    assert.equal((await client.call("get_status")).status, "PASS");
  } finally {
    await client?.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(external, { recursive: true, force: true });
  }
}
console.log(
  "Local symlink retargeting, external inputs, dangling links and ignored dependencies passed.",
);
