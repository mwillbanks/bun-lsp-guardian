import { strict as assert } from "node:assert";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Session } from "../../packages/guardian/src/lsp/client";
import { connect } from "./mcp-client";

export async function verifyRuntimeFence(command: string[]) {
  const base = mkdtempSync(join(tmpdir(), "guardian-runtime-"));
  const root = join(base, "consumer");
  const selector = join(base, "version");
  const executed = join(base, "executed");
  try {
    mkdirSync(root);
    mkdirSync(join(root, "node_modules/typescript"), { recursive: true });
    writeFileSync(join(root, "tsconfig.json"), "{}");
    writeFileSync(join(root, "subject.ts"), "export const value=1;");
    writeFileSync(
      join(root, "subject.test.ts"),
      'import {test,expect} from "bun:test";import {value} from "./subject";test("value",()=>expect(value).toBe(1));',
    );
    writeFileSync(
      join(base, "bun"),
      `#!${Bun.which("bun")}
const args=Bun.argv.slice(2);
const version=await Bun.file("../version").text();
if(args[0]==="--revision"){
  if(version==="error") process.exit(1);
  // The admission and final probes agree. Only the runner sees the other Bun.
  if(version==="1.5.0+admission")await Bun.write("../version","1.5.0+runner");
  if(version==="1.5.0+runner")await Bun.write("../version","1.5.0+admission");
  console.log(version);
} else {
  await Bun.write("../executed",args[0]);
  if(args[0]==="test")await Bun.write("../tests-launched","1");
  if(version.endsWith("race"))await Bun.write("../version","1.5.0+changed");
  process.exit(await Bun.spawn([process.execPath,...args],{stdin:"inherit",stdout:"inherit",stderr:"inherit"}).exited);
}
`,
      { mode: 0o755 },
    );
    const PATH = base + delimiter + process.env.PATH;
    const env = {
      ...process.env,
      PATH,
      GUARDIAN_LINT: "off",
      GUARDIAN_SHARED: "0",
      GUARDIAN_TYPES: "on",
    };
    const client = await connect(root, command, env);
    const lsp = new Session(
      ["/usr/bin/env", "PATH=" + PATH, ...command, "--guardian-lsp"],
      root,
    );
    try {
      await lsp.initialize();
      for (const version of ["1.4.0", "error"]) {
        writeFileSync(selector, version);
        const status = await client.call("get_status");
        assert.equal(status.providers.tests.state, "UNAVAILABLE");
        assert.equal(status.providers.lint.state, "DISABLED");
        for (const value of [
          await client.call("get_coverage"),
          await lsp.request<{
            status: string;
            verifiedGeneration: number | null;
          }>("bunTest/status"),
        ]) {
          assert.notEqual(value.status, "PASS");
          assert.equal(value.verifiedGeneration, null);
        }
        assert.ok(
          !existsSync(executed),
          "An unsupported runtime launched a provider",
        );
      }
      for (const run of [
        () => client.call("get_status"),
        () => client.call("get_coverage"),
        () =>
          lsp.request<{ status: string; verifiedGeneration: number | null }>(
            "bunTest/status",
          ),
      ]) {
        writeFileSync(selector, "1.5.0+admission");
        const mismatch = await run();
        assert.equal(mismatch.status, "STALE");
        assert.equal(mismatch.verifiedGeneration, null);
        assert.ok(
          !existsSync(join(base, "tests-launched")),
          "Runner used different Bun than admission",
        );
      }
      for (const run of [
        () => client.call("get_coverage"),
        () =>
          lsp.request<{
            status: string;
            verifiedGeneration: number | null;
            executed: number;
          }>("bunTest/status"),
      ]) {
        writeFileSync(selector, "1.5.0+race");
        const changed = await run();
        assert.equal(changed.status, "STALE");
        assert.equal(changed.verifiedGeneration, null);
        writeFileSync(selector, "1.5.0+stable");
        const valid = await run();
        assert.equal(valid.status, "PASS");
        assert.equal(valid.executed, 1);
      }
    } finally {
      lsp.close();
      await client.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}
