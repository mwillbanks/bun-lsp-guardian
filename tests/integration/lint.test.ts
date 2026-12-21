import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { connect } from "./mcp-client";
import { Session } from "../../packages/guardian/src/lsp/client";
import { bunRuntime } from "../../packages/guardian/src/runtime";
import { verifyRuntimeFence } from "./runtime-fence";
import { gitExcludes } from "../../packages/guardian/src/lsp/lint";

test("nested consumers track shared Git exclusions and reject malformed worktree links", () => {
  const base = mkdtempSync(join(tmpdir(), "guardian-excludes-"));
  try {
    const nested = join(base, "app");
    mkdirSync(nested);
    const marker = join(base, ".git");
    writeFileSync(marker, "broken");
    expect(() => gitExcludes(nested)).toThrow(
      "Invalid Git directory reference",
    );
    writeFileSync(marker, "gitdir: admin/trees/one\n");
    mkdirSync(join(base, "admin/trees/one"), { recursive: true });
    writeFileSync(join(base, "admin/trees/one/commondir"), "../..\n");
    expect(gitExcludes(nested)).toBeUndefined();
    mkdirSync(join(base, "admin/info"));
    const exclude = join(base, "admin/info/exclude");
    writeFileSync(exclude, "hidden.ts\n");
    const first = gitExcludes(nested);
    expect(first).toContain(exclude);
    writeFileSync(exclude, "");
    expect(gitExcludes(nested)).not.toBe(first);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("tests and coverage require a stable and supported Bun even without lint", async () => {
  await verifyRuntimeFence([
    Bun.which("bun")!,
    join(import.meta.dir, "../../packages/guardian/mcp-lsp-bridge.ts"),
  ]);
});

test("subscription prepares preserve active and reusable test evidence, unlike a failed fence", async () => {
  const root = mkdtempSync(join(tmpdir(), "guardian-subscribe-"));
  const lsp = new Session(
    [
      Bun.which("bun")!,
      join(import.meta.dir, "../../packages/guardian/bun-test-lsp.ts"),
      "--bridged",
    ],
    root,
  );
  try {
    writeFileSync(
      join(root, "ok.test.ts"),
      'import { test } from "bun:test"; test("ok", () => {});',
    );
    await lsp.initialize();
    const runtime = (await bunRuntime(new AbortController().signal, Infinity))!
      .key;
    type Plan = { token: string; generation: number };
    const plan = await lsp.request<Plan>("bunTest/prepare", { runtime });
    const check = { token: plan.token, preparedGeneration: plan.generation };
    const [result, subscription] = await Promise.all([
      lsp.request("bunTest/status", check),
      lsp.request<Plan>("bunTest/prepare"),
    ]);
    expect(result).toMatchObject({ status: "PASS", executed: 1 });
    expect(subscription.token).toBe(plan.token);
    await lsp.request("bunTest/prepare");
    expect(await lsp.request("bunTest/status", check)).toMatchObject({
      status: "PASS",
      executed: 0,
    });
    const failed = await lsp.request<Plan>("bunTest/fence");
    expect(failed.token).not.toBe(plan.token);
    expect(await lsp.request("bunTest/status", check)).toMatchObject({
      status: "STALE",
    });
  } finally {
    lsp.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("lint evidence follows nested CLI edits and ignores untracked output trees", async () => {
  const root = mkdtempSync(join(tmpdir(), "guardian-cli-"));
  let client: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    mkdirSync(join(root, "bin/tools"), { recursive: true });
    const cli = join(root, "bin/tools/cli.ts");
    writeFileSync(cli, "export {};");
    writeFileSync(
      join(root, "ok.test.ts"),
      'import { test } from "bun:test"; test("ok", () => {});',
    );
    client = await connect(root, undefined, {
      ...process.env,
      GUARDIAN_SHARED: "0",
      GUARDIAN_TYPES: "off",
      GUARDIAN_LINT: "on",
    });
    const first = await client.call("get_status");
    expect(first.status).toBe("PASS");
    writeFileSync(cli, "debugger;");
    const broken = await client.call("get_status");
    expect(broken.status).toBe("FAIL");
    expect(broken.providersReused).toBe(false);
    expect(broken.providers.lint.diagnostics.map((d) => d.file)).toContain(
      "bin/tools/cli.ts",
    );
    writeFileSync(cli, "export {};");
    for (const directory of [
      "dist",
      "pkg/build",
      "coverage",
      "bin/benchmarks",
    ]) {
      mkdirSync(join(root, directory), { recursive: true });
      writeFileSync(join(root, directory, "ignored.ts"), "debugger;");
    }
    const repaired = await client.call("get_status");
    expect(repaired.status).toBe("PASS");
    expect(repaired.revision).toBe(first.revision);
  } finally {
    await client?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("Bun lint fences Git excludes and the runtime behind a stable shim", async () => {
  const base = mkdtempSync(join(tmpdir(), "guardian-lint-"));
  const root = join(base, "consumer");
  try {
    mkdirSync(root);
    const common = join(base, "common");
    mkdirSync(join(common, "info"), { recursive: true });
    mkdirSync(join(common, "worktrees", "consumer"), { recursive: true });
    writeFileSync(join(root, ".git"), "gitdir: ../common/worktrees/consumer\n");
    writeFileSync(
      join(common, "worktrees", "consumer", "commondir"),
      "../..\n",
    );
    const exclude = join(common, "info", "exclude");
    writeFileSync(exclude, "ignored.ts\n");
    writeFileSync(join(root, "ignored.ts"), "debugger;\n");
    writeFileSync(
      join(root, "sample.test.ts"),
      'import { test } from "bun:test"; test("ok", () => {});',
    );
    const selector = join(root, ".tool-versions");
    writeFileSync(selector, "1.5.0+first");
    writeFileSync(
      join(base, "bun"),
      `#!${Bun.which("bun")}
const args = Bun.argv.slice(2);
const version = (await Bun.file(".tool-versions").text()).trim();
if (args[0] === "--revision" && version.endsWith("probe")) {
  if (await Bun.file(".git/first-probe").exists()) await Bun.write("bin/tools/cli.ts", "export const changed = true;");
  else await Bun.write(".git/first-probe", "1");
}
if (args[0] === "lint" && version.endsWith("race")) await Bun.write(".git/info/exclude","ignored.ts");
if (args[0] === "--revision" || args[0] === "--version") console.log(version);
else if (args[0] === "lint" && version.endsWith("second")) process.exit(2);
else process.exit(await Bun.spawn([process.execPath,...args], { stdin:"inherit", stdout:"inherit", stderr:"inherit" }).exited);
`,
      { mode: 0o755 },
    );
    const client = await connect(
      root,
      [
        Bun.which("bun")!,
        join(import.meta.dir, "../../packages/guardian/mcp-lsp-bridge.ts"),
      ],
      {
        ...process.env,
        BUN_BE_BUN: undefined,
        GUARDIAN_SHARED: "0",
        GUARDIAN_TYPES: "off",
        PATH: base + delimiter + process.env.PATH,
      },
    );
    try {
      const first = await client.call("get_status");
      expect(first.providers.lint.state).not.toBe("UNAVAILABLE");
      expect((await client.call("get_status")).providersReused).toBe(true);
      rmSync(exclude);
      const visible = await client.call("get_status");
      expect(visible.providersReused).toBe(false);
      expect(visible.providers.lint.state).toBe("FAIL");
      expect(visible.revision).toBe(first.revision);
      rmSync(join(root, ".git"));
      mkdirSync(join(root, ".git/info"), { recursive: true });
      const local = join(root, ".git/info/exclude");
      writeFileSync(local, "ignored.ts\n");
      expect((await client.call("get_status")).providers.lint.state).toBe(
        "PASS",
      );
      rmSync(local);
      const restored = await client.call("get_status");
      expect(restored.providers.lint.state).toBe("FAIL");
      expect(restored.revision).toBe(first.revision);
      writeFileSync(selector, "1.5.0+second");
      const switched = await client.call("get_status");
      expect(switched.providersReused).toBe(false);
      expect(switched.executedFiles).toEqual(["sample.test.ts"]);
      expect(switched.revision).toBe(first.revision);
      expect(switched.providers.lint.state).toBe("UNAVAILABLE");
      writeFileSync(selector, "1.5.0+race");
      const raced = await client.call("get_status");
      expect(raced.status).toBe("STALE");
      expect(raced.verifiedGeneration).toBeNull();
      mkdirSync(join(root, "bin/tools"), { recursive: true });
      writeFileSync(selector, "1.5.0+probe");
      const edited = await client.call("get_status");
      expect(edited.status).toBe("STALE");
      expect(edited.verifiedGeneration).toBeNull();
    } finally {
      await client.close();
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
