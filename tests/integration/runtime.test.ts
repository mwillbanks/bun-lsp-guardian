import { expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { Socket } from "node:net";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTests } from "../../packages/guardian/src/test/runner";
import { referenceTests } from "./reference";
import { coverage } from "../../packages/guardian/src/test/coverage";
import { parseJUnit } from "../../packages/guardian/src/test/junit";
import { snapshot } from "../../packages/guardian/src/workspace/inventory";
import { resolver } from "../../packages/guardian/src/workspace/resolver";
import { serveLsp } from "../../packages/guardian/bun-test-lsp";
import { serveMcp } from "../../packages/guardian/mcp-lsp-bridge";
import {
  frame,
  Frames,
  Session,
  Provider,
} from "../../packages/guardian/src/lsp/client";
import { serveTypes } from "../../packages/guardian/src/lsp/providers";
import {
  sharedVerifier,
  serveShared,
} from "../../packages/guardian/src/lsp/shared";

// Run the same server loops as the executables. Only the transport endpoints
// change. Each response releases the next request, never a timing delay.
test("runtime servers verify a disposable consumer and recover after edits", async () => {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "guardian-runtime-"));
  const env = { ...process.env };
  try {
    process.chdir(dir);
    process.env.GUARDIAN_PROFILE = "1";
    process.env.GUARDIAN_EVIDENCE = "1";
    delete process.env.GUARDIAN_SHARED;
    delete process.env.GUARDIAN_LINT;
    delete process.env.GUARDIAN_TYPES;
    symlinkSync(join(cwd, "node_modules"), "node_modules", "dir");
    const config =
      '{"compilerOptions":{"types":[],"skipLibCheck":true},"include":["subject.ts"]}';
    writeFileSync("tsconfig.json", config);
    writeFileSync(
      "subject.ts",
      'export const n: number = "wrong";\nif (true) { debugger; }',
    );
    writeFileSync(
      "subject.test.ts",
      'import { test, expect } from "bun:test"; test("value",()=>expect(2).toBe(1));',
    );
    symlinkSync("subject.ts", "alias.ts");
    symlinkSync("subject.ts", "second.ts");
    const disk = snapshot(dir);
    expect(
      resolver(process.cwd(), disk).lookup(
        join(process.cwd(), "subject.test.ts"),
        "./alias",
      ),
    ).toBe("subject.ts");
    rmSync("alias.ts");
    rmSync("second.ts");
    symlinkSync("missing.ts", "dangling.ts");
    expect(() => snapshot(dir)).toThrow();
    rmSync("dangling.ts");
    const frames = new Frames();
    let response = Promise.withResolvers<any>();
    const notices: any[] = [];
    function read(bytes: Uint8Array) {
      for (const message of frames.push(bytes)) {
        if (message.id === undefined) notices.push(message);
        else response.resolve(message);
      }
      return Promise.resolve(bytes.length);
    }
    let id = 0;
    async function* request(method: string, params = {}, json = false) {
      response = Promise.withResolvers<any>();
      const msg = { jsonrpc: "2.0", method, id: ++id, params };
      yield json ? Buffer.from(JSON.stringify(msg) + "\n") : frame(msg);
      const reply = await response.promise;
      expect(reply.id).toBe(id);
      return reply;
    }
    async function* types() {
      yield* request("initialize");
      expect((yield* request("guardian/check")).result.length).toBeGreaterThan(
        0,
      );
      writeFileSync(
        "subject.ts",
        'export const n: number = "different"; debugger;',
      );
      expect((yield* request("guardian/check")).result.length).toBeGreaterThan(
        0,
      );
      const plan = { token: "first", changed: [], reset: true };
      expect(
        (yield* request("guardian/check", { plan })).result.metrics.reset,
      ).toBe(true);
      expect(
        (yield* request("guardian/check", {
          plan: { ...plan, reset: false, base: "first" },
        })).result.metrics.reset,
      ).toBe(false);
      writeFileSync(
        "subject.ts",
        'export const n: number = "updated"; debugger;',
      );
      expect(
        (yield* request("guardian/check", {
          plan: {
            ...plan,
            base: "first",
            changed: ["subject.ts"],
            reset: false,
          },
        })).result.metrics.reset,
      ).toBe(false);
      writeFileSync("sub.json", config);
      writeFileSync(
        "tsconfig.json",
        JSON.stringify({
          ...JSON.parse(config),
          references: [{ path: "sub.json" }],
        }),
      );
      expect(
        (yield* request("guardian/check", {
          plan: {
            ...plan,
            base: "first",
            changed: ["subject.ts"],
            reset: false,
          },
        })).result.metrics.changed,
      ).toBe(1);
      writeFileSync("tsconfig.json", "{");
      expect((yield* request("guardian/check")).error.code).toBe(-32603);
      writeFileSync("tsconfig.json", config);
    }
    await serveTypes(types(), read);
    async function* standalone() {
      yield* request("initialize");
      yield frame({ jsonrpc: "2.0", method: "textDocument/didSave" });
      expect((yield* request("unknown")).error.code).toBe(-32601);
      expect(
        (yield* request("bunTest/status", { files: [false] })).error.code,
      ).toBe(-32602);
      const failed = (yield* request("bunTest/run")).result;
      expect(failed.status).toBe("FAIL");
      expect(failed.runnerMetrics[0]).toMatchObject({
        argvBytes: expect.any(Number),
        peakRss: expect.any(Number),
        spawnMs: expect.any(Number),
        executionMs: expect.any(Number),
        parseMs: expect.any(Number),
        fileMs: { "subject.test.ts": expect.any(Number) },
      });
      expect(failed.identities).toContainEqual({
        file: "subject.test.ts",
        test: "value",
        failed: true,
      });
      expect(notices.some((n) => n.params.diagnostics.length)).toBe(true);
      writeFileSync(
        "subject.test.ts",
        'import { test, expect } from "bun:test"; test("value",()=>expect(1).toBe(1));',
      );
      yield* request("shutdown");
    }
    await serveLsp(standalone(), read, false);
    async function* bridged() {
      const { token, generation } = (yield* request("bunTest/prepare")).result;
      expect(
        (yield* request("bunTest/prepare", { base: token })).result.reset,
      ).toBe(false);
      expect((yield* request("bunTest/fence")).result.token).toBe(token);
      expect(
        (yield* request("bunTest/status", {
          token,
          preparedGeneration: generation,
        })).result.status,
      ).toBe("PASS");
      yield frame({
        jsonrpc: "2.0",
        method: "$/cancelRequest",
        params: { id },
      });
      expect(
        (yield* request("bunTest/status", {
          token: "expired",
          preparedGeneration: generation,
        })).result.status,
      ).toBe("STALE");
      symlinkSync("absent.ts", "unknown.ts");
      expect((yield* request("bunTest/prepare")).error.code).toBe(-32603);
      expect((yield* request("bunTest/coverage")).error.code).toBe(-32603);
      rmSync("unknown.ts");
    }
    await serveLsp(bridged(), read, true);
    async function* call(name: string, args = {}) {
      const reply = yield* request(
        "tools/call",
        { name, arguments: args },
        true,
      );
      if (reply.error) return reply.error;
      return JSON.parse(reply.result.content[0].text);
    }
    async function* bridge() {
      yield* request("initialize", {}, true);
      yield* request("ping", {}, true);
      yield Buffer.from("broken\n");
      yield Buffer.from(
        '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":0}}\n',
      );
      expect((yield* call("force_run", { files: [null] })).code).toBe(-32602);
      expect((yield* request("tools/list", {}, true)).result.tools.length).toBe(
        4,
      );
      expect((yield* call("get_status", { files: [null] })).code).toBe(-32602);
      expect((yield* call("get_details", { id: "gone" })).code).toBe(-32602);
      const first = yield* call("get_status", { compact: true });
      expect(first.status).toBe("FAIL");
      expect(
        (yield* call("get_details", { id: first.id })).diagnostics.length,
      ).toBeGreaterThan(0);
      expect((yield* call("get_status")).providersReused).toBe(true);
      for (let i = 0; i < 16; i++) yield* call("get_status", { compact: true });
      expect((yield* call("get_details", { id: first.id })).code).toBe(-32602);
      writeFileSync("subject.ts", "export const n = 1;");
      expect((yield* call("force_run")).status).toBe("PASS");
      yield* call("get_coverage");
      process.env.GUARDIAN_TYPES = "off";
      process.env.GUARDIAN_LINT = "off";
      writeFileSync(
        "subject.test.ts",
        'import {test} from "bun:test"; test("failure",()=>{ throw Error("boom") });',
      );
      expect((yield* call("force_run")).status).toBe("FAIL");
      writeFileSync(
        "subject.test.ts",
        'import {test} from "bun:test"; test("edit",()=> Bun.write("subject.ts","export const n = 3;"));',
      );
      expect((yield* call("force_run")).status).toBe("STALE");
      writeFileSync(
        "subject.test.ts",
        'import {test} from "bun:test"; test("ok",()=>{});',
      );
      delete process.env.GUARDIAN_TYPES;
      rmSync("tsconfig.json");
      expect((yield* call("get_status")).status).toBe("UNAVAILABLE");
      symlinkSync("missing.ts", "broken.ts");
      expect((yield* call("get_status")).status).toBe("UNAVAILABLE");
    }
    await serveMcp(bridge(), async (message) => {
      response.resolve(message);
      return 0;
    });
    rmSync("broken.ts");
    const stdout = spyOn(process.stdout, "write").mockImplementation(
      (_chunk, callback) => {
        if (typeof callback === "function") callback();
        return true;
      },
    );
    try {
      async function* initialize() {
        yield frame({ jsonrpc: "2.0", method: "initialize", id: 1 });
      }
      await serveLsp(initialize());
      await serveTypes(initialize());
      async function* ping() {
        yield Buffer.from('{"jsonrpc":"2.0","method":"ping","id":1}\n');
      }
      await serveMcp(ping());
      expect(stdout).toHaveBeenCalledTimes(3);
    } finally {
      stdout.mockRestore();
    }
    for (const serve of [serveLsp, serveMcp, serveTypes]) {
      const exited = Promise.withResolvers<number>();
      const lifecycle = Object.assign(new EventEmitter(), {
        exit: exited.resolve,
      }) as unknown as NodeJS.Process;
      async function* terminate() {
        lifecycle.emit("SIGTERM");
        expect(await exited.promise).toBe(0);
        yield new Uint8Array();
      }
      if (serve === serveLsp)
        await serveLsp(terminate(), undefined, false, lifecycle);
      else if (serve === serveMcp)
        await serveMcp(terminate(), undefined, lifecycle);
      else await serveTypes(terminate(), undefined, lifecycle);
    }
  } finally {
    process.chdir(cwd);
    for (const key of [
      "GUARDIAN_PROFILE",
      "GUARDIAN_EVIDENCE",
      "GUARDIAN_SHARED",
      "GUARDIAN_TYPES",
      "GUARDIAN_LINT",
    ]) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transport routes concurrent replies and rejects pending requests on exit", async () => {
  const command = [
    Bun.which("bun")!,
    join(import.meta.dir, "../protocol/peer.ts"),
  ];
  const session = new Session(command);
  try {
    expect(
      await Promise.all([session.request("echo"), session.request("echo")]),
    ).toEqual([1, 2]);
    await expect(session.request("terminate")).rejects.toThrow();
    await expect(session.request("echo")).rejects.toThrow();
  } finally {
    session.close();
  }
  const invalid = new Session([
    Bun.which("bun")!,
    "-e",
    'console.error("peer failed"); process.stdout.write("Content-Length: bad\\r\\n\\r\\n")',
  ]);
  try {
    await expect(invalid.request("echo")).rejects.toThrow();
  } finally {
    invalid.close();
  }
  const cancelled = new Session(command);
  const controller = new AbortController();
  const pending = cancelled.request(
    "guardian/check",
    {},
    undefined,
    controller.signal,
  );
  controller.abort();
  await expect(pending).rejects.toThrow("cancelled");
  const provider = new Provider([Bun.which("bun")!, "-e", "process.exit(2)"]);
  await expect(provider.request("echo")).rejects.toThrow("provider exited");
});

test("missing owner launch rejects mismatched handshakes without replaying", async () => {
  const client = sharedVerifier(import.meta.path, [
    Bun.which("bun")!,
    "-e",
    'process.stdout.write("wrong")',
    "--",
  ]);
  try {
    await expect(client.initialize()).rejects.toThrow("identity changed");
  } finally {
    client.close();
  }
});

test("serial batches preserve native identities, preload and coverage", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "guardian-capacity-")));
  const evidence = process.env.GUARDIAN_EVIDENCE;
  const batches = process.env.GUARDIAN_TEST_BATCHES;
  try {
    process.env.GUARDIAN_EVIDENCE = "1";
    const files = ["a.test.ts", "b.test.ts"];
    writeFileSync(
      join(root, "bunfig.toml"),
      '[test]\npreload=["./setup.ts"]\n',
    );
    writeFileSync(join(root, "setup.ts"), 'process.env.READY="yes";');
    writeFileSync(
      join(root, "subject.ts"),
      "export function value(side:boolean) {\n if(side) {\n  return 1;\n }\n return 2;\n}\n",
    );
    for (const [i, file] of files.entries())
      writeFileSync(
        join(root, file),
        'import {test,expect} from "bun:test";import {value} from "./subject";test("same",()=>{ expect(process.env.READY).toBe("yes"); expect(value(' +
          (i === 0) +
          ")).toBe(" +
          (i + 1) +
          "); });",
      );
    const expected = referenceTests(root, root, files, true);
    const signal = new AbortController().signal;
    const costs = new Map(files.map((file) => [file, 15000]));
    delete process.env.GUARDIAN_TEST_BATCHES;
    const single = await runTests(root, files, true, signal, { costs });
    const nativeCoverage = readFileSync(join(root, "lcov.info"), "utf8");
    expect(coverage({ report: nativeCoverage }).complete, nativeCoverage).toBe(
      true,
    );
    expect(single.reason).toBeUndefined();
    expect(single.metrics).toHaveLength(1);
    // A long checkout path must not consume argv space once per test.
    const nested = join(root, "nested-" + "x".repeat(100));
    mkdirSync(nested);
    for (const file of files)
      writeFileSync(
        join(nested, file),
        'import { test } from "bun:test"; test("selected", () => {});',
      );
    const refused = await runTests(nested, files, true, signal, {
      admittedRuntime: "previous-runtime",
    });
    expect(refused.status).toBe("ERROR");
    expect(refused.runtimeChanged).toBe(true);
    expect(refused.reason).toContain("runtime changed");
    expect(refused.metrics).toHaveLength(0);
    expect(refused.outcomes.size).toBe(0);
    expect(refused.report).toBeUndefined();
    expect(refused.identities).toBeUndefined();
    const shortRun = await runTests(nested, files, false, signal);
    expect(shortRun.status).toBe("PASS");
    expect(shortRun.metrics![0].argvBytes).toBe(
      (await runTests(root, files, false, signal)).metrics![0].argvBytes,
    );
    process.env.GUARDIAN_TEST_BATCHES = "serial";
    const result = await runTests(root, files, true, signal, { costs });
    expect(result.reason).toBeUndefined();
    expect(result.status).toBe("PASS");
    expect(result.metrics).toHaveLength(2);
    expect(result.identities).toEqual(expected.identities);
    expect([...result.outcomes.keys()]).toEqual(files);
    expect(coverage({ report: result.report })).toEqual(
      coverage({ report: nativeCoverage }),
    );
    expect(coverage({ report: result.report }).complete).toBe(true);
    const expired = await runTests(root, files, false, signal, { deadline: 0 });
    expect(expired.reason).toContain("deadline");
    expect(expired.outcomes.size).toBe(0);
    writeFileSync(join(root, files[0]), 'throw Error("batch setup failed");');
    const mixed = await runTests(root, files, false, signal, { costs });
    expect(mixed.status).toBe("FAIL");
    expect(mixed.outcomes.size).toBe(0);
    expect(mixed.identities).toBeUndefined();
    expect(mixed.failures[0].file).toBe("");
    expect(mixed.failures[0].message).toContain("batch setup failed");
    writeFileSync(join(root, files[1]), 'process.kill(process.pid,"SIGKILL");');
    const killed = await runTests(root, files, false, signal, { costs });
    expect(killed.status).toBe("ERROR");
    expect(killed.reason).toContain("external");
    expect(killed.metrics?.[1].termination).toBe("external");
    expect(killed.failures[0].file).toBe("");
    expect(killed.failures[0].message).toContain("batch setup failed");
    expect(killed.outcomes.size).toBe(0);
    expect(killed.identities).toBeUndefined();
  } finally {
    if (evidence === undefined) delete process.env.GUARDIAN_EVIDENCE;
    else process.env.GUARDIAN_EVIDENCE = evidence;
    if (batches === undefined) delete process.env.GUARDIAN_TEST_BATCHES;
    else process.env.GUARDIAN_TEST_BATCHES = batches;
    rmSync(root, { recursive: true, force: true });
  }
});

test("malformed result formats cannot become passing evidence", () => {
  expect(() => parseJUnit("<!DOCTYPE testsuite><testsuite/>")).toThrow(
    "doctype",
  );
  expect(coverage({ report: "SF:a\nDA:broken\nend_of_record" }).complete).toBe(
    false,
  );
  expect(
    coverage({ report: "SF:a\nDA:3,0\nDA:1,0\nend_of_record" }).uncoveredLines
      .a,
  ).toEqual([1, 3]);
});

test("local owner handles cancellation and disconnects on rejected work", async () => {
  const entry = import.meta.path;
  const started = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const owner = await serveShared(
    entry,
    async (_, args, signal) => {
      if ("reject" in args) throw Error("rejected");
      if ("hold" in args) {
        started.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve()),
        );
      }
      return { status: "PASS" };
    },
    stopped.resolve,
    (message) => expect(message).toStartWith("ready:"),
  );
  const client = sharedVerifier(entry, [
    Bun.which("bun")!,
    "-e",
    "process.exit(1)",
  ]);
  const controller = new AbortController();
  try {
    await serveShared(
      entry,
      async () => ({}),
      () => {},
      (message) => expect(message).toBe("busy"),
    );
    const channel = await client.initialize();
    expect(
      await client.request("bunTest/status", {}, controller.signal),
    ).toEqual({
      status: "PASS",
      ...(process.env.GUARDIAN_PROFILE === "1"
        ? { queueMs: expect.any(Number) }
        : {}),
    });
    const work = client.request(
      "bunTest/run",
      { hold: true },
      controller.signal,
    );
    await started.promise;
    controller.abort();
    await expect(work).rejects.toThrow();
    await expect(
      client.request(
        "bunTest/run",
        { reject: true },
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    expect(channel.socket.destroyed).toBe(true);
    for (const event of [
      "timeout",
      "malformed response",
      "malformed request",
      "remote error",
      "client error",
    ]) {
      const peer = Promise.withResolvers<Socket>();
      owner!.server.once("connection", peer.resolve);
      const { socket } = await client.initialize();
      const remote = await peer.promise;
      const disconnected = new Promise<void>((resolve) =>
        remote.once("close", () => resolve()),
      );
      const closed = new Promise<void>((resolve) =>
        socket.once("close", () => resolve()),
      );
      if (event === "malformed request") socket.write("bad JSON\n");
      else if (event === "malformed response") remote.write("bad JSON\n");
      else if (event === "remote error")
        remote.emit("error", new Error("connection lost"));
      else if (event === "client error")
        socket.emit("error", new Error("connection lost"));
      else socket.emit("timeout");
      await Promise.all([closed, disconnected]);
    }
    owner!.retire();
    await stopped.promise;
  } finally {
    client.close();
    owner?.server.close();
  }
});
