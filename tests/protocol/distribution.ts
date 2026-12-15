// Integration-only: exercise real process exit, single-file installation and provider restarts.
import { strict as assert } from "node:assert";
import { copyFileSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { Session } from "../../packages/guardian/src/lsp/client";
import { createConsumer, put } from "../e2e/consumer";
import { connect } from "../integration/mcp-client";

const bin = resolve(process.argv[2] ?? "bin");
const suffix = process.platform === "win32" ? ".exe" : "";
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
try {
  const isolated = join(root, "bin", "isolated bridge" + suffix);
  mkdirSync(join(root, "bin"));
  const bridge = join(bin, "mcp-lsp-bridge" + suffix);
  copyFileSync(bridge, isolated);
  const installed = await connect(root, [isolated], {
    ...process.env,
    GUARDIAN_SHARED: "1",
  });
  try {
    const result = await installed.call("get_status");
    assert.equal(result.status, "PASS", JSON.stringify(result));
    for (const name of ["tests", "types", "lint"])
      assert.equal(result.providers[name].state, "PASS");
  } finally {
    await installed.close();
  }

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
  const mcp = await connect(root, [bridge]);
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
  console.log(
    "Single-file installation, standalone framing, argument errors and TypeScript recovery passed.",
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
