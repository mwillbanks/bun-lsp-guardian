// Integration-only: exercise real process exit, single-file installation and provider restarts.
import { strict as assert } from "node:assert";
import { chmodSync, mkdtempSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { compilation } from "../../packages/guardian/build-profile";
import { Session } from "../../packages/guardian/src/lsp/client";
import { createConsumer, put } from "../e2e/consumer";
import { connect } from "../integration/mcp-client";
import { replay } from "./peer";
import { verifyRuntimeFence } from "../integration/runtime-fence";

const bin = resolve(process.argv[2] ?? "bin");
const { name, profile } = compilation([
  "--profile",
  process.argv[3] ?? "bytecode",
]);
const archive = process.argv[4];
const report = process.argv[5];
const packageFile = process.argv[6];
const peer = new Session([process.execPath, join(import.meta.dir, "peer.ts")]);
try {
  assert.deepEqual(
    await Promise.all([peer.request("echo"), peer.request("echo")]),
    [1, 2],
  );
  const lost = await Promise.allSettled([
    peer.request("pending"),
    peer.request("terminate"),
  ]);
  assert.deepEqual(
    lost.map((p) => p.status),
    ["rejected", "rejected"],
  );
} finally {
  peer.close();
}

// Bound real process deadlines here rather than using timers in unit tests.
for (const cancel of [false, true]) {
  const stalled = new Session([
    process.execPath,
    join(import.meta.dir, "peer.ts"),
  ]);
  try {
    const pending = stalled.request("pending", {}, cancel ? 60000 : 100);
    if (cancel) stalled.close("cancelled");
    await assert.rejects(pending, cancel ? /cancelled/ : /timed out/);
    assert.ok(stalled.closed);
  } finally {
    stalled.close();
  }
}
const root = await createConsumer();
const extraction = mkdtempSync(join(tmpdir(), "guardian distribution "));
try {
  const isolated = join(extraction, name);
  const home = join(extraction, "temporary home");
  function tar(...args: string[]) {
    const result = Bun.spawnSync(["tar", ...args], { timeout: 30000 });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    return result.stdout.toString().trim();
  }
  const artifact = archive ?? join(extraction, name + ".tar.gz");
  if (!archive) tar("-czf", artifact, "-C", bin, name);
  assert.equal(tar("-tzf", artifact), name);
  tar("-xzf", artifact, "-C", extraction);
  await verifyRuntimeFence([isolated]);
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    GUARDIAN_SHARED: "0",
    GUARDIAN_TELEMETRY: "1",
  };
  function cli(...args: string[]) {
    return Bun.spawnSync([isolated, ...args], {
      cwd: root,
      env,
      timeout: 5000,
    });
  }
  // Guardian must ignore workspace startup hooks and dotenv. Only the external
  // test runtime loads the consumer's test preload and environment.
  put(root, "bunfig.toml", 'preload = ["./must-not-run.ts"]\n');
  const skills = cli("skills", "list");
  assert.equal(skills.exitCode, 0, skills.stderr.toString());
  const names = skills.stdout.toString().trim().split("\n");
  assert.equal(names.length, 3);
  for (const id of names) {
    const loaded = cli("skills", "load", id);
    assert.equal(loaded.exitCode, 0);
    assert.match(loaded.stdout.toString(), /^---/);
  }
  const mapped = cli("skills", "load", "invalid");
  assert.notEqual(mapped.exitCode, 0);
  assert.match(mapped.stderr.toString(), /guardian\/src\/intent\.ts:\d+:\d+/);
  put(root, "bunfig.toml", '[test]\npreload = ["./setup.ts"]\n');
  put(
    root,
    ".env",
    "GUARDIAN_TYPES=off\nGUARDIAN_LINT=off\nGUARDIAN_DOTENV_FIXTURE=loaded\n",
  );
  put(
    root,
    "runtime.test.ts",
    `import { test,expect } from "bun:test";
    test("consumer Bun",()=>{
      expect(process.env.BUN_BE_BUN).toBeUndefined();
      expect(process.env.GUARDIAN_DOTENV_FIXTURE).toBe("loaded");
      expect(process.env.GUARDIAN_FIXTURE).toBe("ready");
    });`,
  );
  put(
    root,
    "tsconfig.json",
    "// JSONC\n" + (await Bun.file(join(root, "tsconfig.json")).text()),
  );
  const missing = await connect(root, [isolated], {
    ...env,
    PATH: "",
    GUARDIAN_TELEMETRY: "0",
  });
  try {
    const unavailable = await missing.call("get_status");
    assert.notEqual(unavailable.status, "PASS");
    assert.match(
      JSON.stringify(unavailable.providers.tests),
      /require Bun 1\.5\.0 or later on PATH/,
    );
  } finally {
    await missing.close();
  }
  const startup = performance.now();
  const client = await connect(root, [isolated], env);
  const startupMs = performance.now() - startup;
  const metrics = await (async () => {
    try {
      const discovery = performance.now();
      await client.request("tools/list", {});
      const discoveryMs = performance.now() - discovery;
      const cold = performance.now();
      const first = await client.call("get_status");
      const coldMs = performance.now() - cold;
      assert.equal(first.status, "PASS", JSON.stringify(first));
      for (const provider of ["tests", "types", "lint"])
        assert.equal(first.providers[provider].state, "PASS");
      const warm = performance.now();
      const repeat = await client.call("get_status");
      const warmMs = performance.now() - warm;
      assert.equal(repeat.status, "PASS");
      assert.equal(repeat.providersReused, true);
      assert.equal(repeat.executed, 0);
      assert.equal(repeat.reused, first.executed);
      const fanout = performance.now();
      const results = await Promise.all(
        Array.from({ length: 4 }, () => client.call("get_status")),
      );
      const fanoutMs = performance.now() - fanout;
      for (const result of results) {
        assert.equal(result.status, "PASS");
        assert.equal(result.ownerId, first.ownerId);
        assert.equal(result.executed, 0);
      }
      const covered = await client.call("get_coverage");
      assert.equal(covered.status, "PASS");
      assert.equal(covered.complete, true);
      assert.deepEqual(covered.uncoveredLines["packages/core/branch.ts"], [5]);
      return {
        profile,
        bytes: Bun.file(isolated).size,
        startupMs,
        discoveryMs,
        coldMs,
        warmMs,
        fanoutMs,
        reused: repeat.reused,
      };
    } finally {
      await client.close();
    }
  })();
  const peakRss = client.peakRss();
  assert.ok(peakRss && peakRss > 0);
  if (report) await Bun.write(report, JSON.stringify({ ...metrics, peakRss }));
  const db = new Database(join(home, ".guardian-analytics/events.sqlite"), {
    readonly: true,
  });
  try {
    assert.ok(
      db
        .query(
          "SELECT 1 FROM events WHERE operation='get_status' AND outcome='PASS'",
        )
        .get(),
    );
  } finally {
    db.close();
  }
  if (packageFile) {
    tar(
      "-xzf",
      packageFile,
      "-C",
      extraction,
      "package/adapter/accept.js",
      "package/adapter/index.js",
    );
    const adapter = join(extraction, "package/adapter");
    const plugin = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        "import plugin from " +
          JSON.stringify(join(adapter, "index.js")) +
          ";if(!plugin)throw Error('Missing plugin')",
      ],
      { cwd: root, timeout: 15000 },
    );
    assert.equal(plugin.exitCode, 0, plugin.stderr.toString());
    const accept = Bun.spawnSync(
      [
        process.execPath,
        join(adapter, "accept.js"),
        "--",
        process.execPath,
        "-e",
        "process.exit(0)",
      ],
      {
        cwd: root,
        env: { ...env, GUARDIAN_EXECUTABLE: isolated },
        timeout: 30000,
      },
    );
    assert.equal(accept.exitCode, 0, accept.stderr.toString());
    assert.match(accept.stderr.toString(), /no verification claimed/i);
  }
  rmSync(join(root, ".env"));
  rmSync(join(root, "runtime.test.ts"));
  const codex = join(home, ".codex");
  mkdirSync(codex, { recursive: true });
  const source = resolve(
    import.meta.dir,
    "../../packages/guardian/mcp-lsp-bridge.ts",
  );
  const findLaunch = (
    command: string,
    options: { cwd?: string; args?: string[] } = {},
    sourceMode = false,
  ) => {
    put(
      codex,
      "config.toml",
      Bun.TOML.stringify({
        mcp_servers: { guardian: { command, ...options } },
      }),
    );
    const child = Bun.spawnSync(
      sourceMode
        ? [process.execPath, source, "doctor", "--json"]
        : [isolated, "doctor", "--json"],
      {
        cwd: root,
        env: { HOME: home, USERPROFILE: home, CODEX_HOME: codex, PATH: "" },
        timeout: 5000,
        killSignal: "SIGKILL",
      },
    );
    assert.ok(child.stdout.length, child.stderr.toString());
    return JSON.parse(child.stdout.toString()).registrations.find(
      (entry: { client: string }) => entry.client === "codex-cli",
    ).launch;
  };
  assert.equal(findLaunch(isolated).state, "ready");
  assert.equal(
    findLaunch(process.execPath, { args: [source] }, true).state,
    "ready",
  );
  assert.equal(
    findLaunch(isolated, { cwd: join(root, "absent") }).state,
    "missing-cwd",
  );
  assert.equal(
    findLaunch(join(root, "missing executable")).state,
    "missing-executable",
  );
  assert.equal(findLaunch("guardian").state, "missing-executable");
  assert.equal(
    findLaunch(process.execPath, {
      args: [join(root, "old checkout", "mcp-lsp-bridge.ts")],
    }).state,
    "missing-source",
  );
  if (process.platform !== "win32") {
    const wrapper = join(root, "bin", "broken shebang");
    put(
      root,
      "bin/broken shebang",
      "#!/usr/bin/env guardian-missing-interpreter\n",
    );
    chmodSync(wrapper, 0o755);
    assert.equal(findLaunch(wrapper).state, "missing-interpreter");
  }
  await replay(root, [isolated], home);

  const standalone = new Session([isolated, "--guardian-lsp"], root);
  try {
    await standalone.initialize();
    const status = await standalone.request<{ status: string }>(
      "bunTest/status",
    );
    assert.equal(status.status, "PASS", JSON.stringify(status));
    assert.equal(await standalone.request("shutdown"), null);
  } finally {
    standalone.close();
  }

  // Hold a real runner open until its parent shuts down; SIGTERM must reap it.
  if (process.platform !== "win32") {
    const started = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const gate = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        started.resolve(Number(new URL(request.url).pathname.slice(1)));
        await release.promise;
        return new Response("released");
      },
    });
    const deadline = setTimeout(
      () => started.reject(Error("No runner reached shutdown gate")),
      10000,
    );
    const file = "shutdown.test.ts";
    put(
      root,
      file,
      `import {test} from "bun:test"; test("pending",async()=>{await fetch("${gate.url}"+process.pid)});`,
    );
    const child = Bun.spawn([isolated, "--guardian-lsp", "--bridged"], {
      cwd: root,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15000,
      killSignal: "SIGKILL",
    });
    try {
      const { frame } = await import("../../packages/guardian/src/lsp/client");
      child.stdin.write(
        frame({
          jsonrpc: "2.0",
          id: 1,
          method: "bunTest/run",
          params: { files: [file] },
        }),
      );
      await child.stdin.flush();
      const pid = await started.promise;
      assert.ok(Number.isSafeInteger(pid) && pid > 1);
      child.kill("SIGTERM");
      await child.exited;
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    } finally {
      clearTimeout(deadline);
      release.resolve();
      if (child.exitCode === null) child.kill();
      await gate.stop(true);
      rmSync(join(root, file));
    }
  }
  const mcp = await connect(root, [isolated]);
  try {
    for (const [tool, args] of [
      ["unknown", {}],
      ["force_run", { files: [1] }],
      ["get_status", { files: [] }],
    ] as const)
      await assert.rejects(mcp.call(tool, args), /-32602/);
    const clean = await mcp.call("get_status");
    assert.equal(clean.status, "PASS", JSON.stringify(clean));
    const compiler = join(root, "node_modules/typescript");
    renameSync(compiler, compiler + ".absent");
    try {
      const absent = await mcp.call("get_status");
      assert.equal(absent.status, "UNAVAILABLE");
      assert.equal(absent.providers.types.state, "UNAVAILABLE");
    } finally {
      renameSync(compiler + ".absent", compiler);
    }
    const recovered = await mcp.call("get_status");
    assert.equal(recovered.status, "PASS", JSON.stringify(recovered));
    put(root, "ambient.d.ts", "declare const fixtureValue: string;");
    put(
      root,
      "unopened.ts",
      "export const value:number=fixtureValue; debugger;",
    );
    const both = await mcp.call("get_status", {
      scope: "affected",
      files: ["apps/api/index.ts"],
    });
    assert.equal(both.status, "FAIL");
    for (const name of ["types", "lint"])
      assert.equal(both.providers[name].state, "FAIL");
    assert.ok(
      both.providers.types.diagnostics.some(
        (d) => d.file === "unopened.ts" && d.code === 2322,
      ),
    );
    put(root, "ambient.d.ts", "declare const fixtureValue: number;");
    put(root, "unopened.ts", "export const value:number=fixtureValue;");
    assert.equal((await mcp.call("get_status")).status, "PASS");
    rmSync(join(root, "unopened.ts"));
    rmSync(join(root, "ambient.d.ts"));
    assert.equal((await mcp.call("get_status")).status, "PASS");
    // A solution config has no direct source files. Type errors must still surface.
    put(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { paths: { "@core": ["./packages/core/index.ts"] } },
        files: [],
        references: [{ path: "./packages/core" }],
      }),
    );
    put(
      root,
      "packages/core/tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          composite: true,
          skipLibCheck: true,
          types: ["bun"],
        },
        include: ["index.ts"],
      }),
    );
    put(
      root,
      "packages/core/index.ts",
      'export const value=1; export const broken:number="wrong";',
    );
    const broken = await mcp.call("get_status");
    assert.equal(broken.providers.types.state, "FAIL");
    assert.ok(
      broken.providers.types.diagnostics.some(
        (d) => d.file === "packages/core/index.ts",
      ),
    );
    put(root, "packages/core/index.ts", "export const value=1;");
    const repaired = await mcp.call("get_status");
    assert.equal(repaired.status, "PASS", JSON.stringify(repaired.diagnostics));
  } finally {
    await mcp.close();
  }
  // The oldest supported peer uses private package imports and the 7.0 API.
  const legacy = Bun.spawnSync(
    [
      process.execPath,
      "add",
      "--dev",
      "--exact",
      "--ignore-scripts",
      "typescript@7.0.2",
    ],
    { cwd: root, timeout: 60_000 },
  );
  assert.equal(legacy.exitCode, 0, legacy.stderr.toString());
  const older = await connect(root, [isolated]);
  try {
    const clean = await older.call("get_status");
    assert.equal(clean.status, "PASS", JSON.stringify(clean));
    put(
      root,
      "packages/core/index.ts",
      'export const value=1; export const broken:number="wrong";',
    );
    const broken = await older.call("get_status");
    assert.equal(broken.providers.types.state, "FAIL");
    assert.ok(broken.providers.types.diagnostics.some((d) => d.code === 2322));
  } finally {
    await older.close();
  }
  console.log(
    "Single-file installation, standalone framing, argument errors and TypeScript recovery passed.",
  );
} finally {
  rmSync(root, { recursive: true, force: true });
  rmSync(extraction, { recursive: true, force: true });
}
