// Integration-only: two independent stdio clients share actual module evidence.
import { strict as assert } from "node:assert";
import {
  appendFileSync,
  readFileSync,
  existsSync,
  watch,
  mkdirSync,
  symlinkSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { generate } from "../../packages/benchmarks/generate";
import { connect } from "../integration/mcp-client";
import { target, edit } from "../../packages/benchmarks/workloads";
type Client = Awaited<ReturnType<typeof connect>>;
type Acquire = () => Promise<Client>;

async function withClients<T>(
  peers: Acquire[],
  acquireParent: Acquire,
  run: (clients: Client[], parent: Client) => Promise<T>,
) {
  const owned = new Set<Client>();
  async function acquire(start: Acquire) {
    const client = await start();
    owned.add(client);
    return client;
  }
  async function closeAll() {
    return Promise.allSettled([...owned].map((client) => client.close()));
  }

  let result: T;
  try {
    const settled = await Promise.allSettled(peers.map(acquire));
    const clients = settled.map((entry) => {
      if (entry.status === "rejected") throw entry.reason;
      return entry.value;
    });
    result = await run(clients, await acquire(acquireParent));
  } catch (error) {
    await closeAll();
    throw error;
  }
  for (const entry of await closeAll()) {
    if (entry.status === "rejected") throw entry.reason;
  }
  return result;
}

async function qualifyStartupFailures(
  root: string,
  command: string[] | undefined,
  env: NodeJS.ProcessEnv,
) {
  for (const phase of ["peer", "parent"]) {
    const pids: number[] = [];
    const start = async () => {
      const client = await connect(root, command, env);
      pids.push(client.pid);
      return client;
    };
    const pidPath = resolve(root, "failed-client.pid");
    const fail = () =>
      connect(
        root,
        [
          process.execPath,
          "-e",
          "await Bun.write(process.argv[1], String(process.pid)); process.exit(7);",
          pidPath,
        ],
        env,
      );
    const notReached = async (): Promise<never> => {
      assert.fail("Startup failure reached the next qualification step");
    };

    await assert.rejects(
      withClients(
        [start, phase === "peer" ? fail : start],
        phase === "peer" ? notReached : fail,
        notReached,
      ),
      /^Error: Unexpected MCP EOF$/,
    );
    assert.equal(pids.length, phase === "peer" ? 1 : 2);
    pids.push(Number(readFileSync(pidPath, "utf8")));
    for (const pid of pids) {
      assert.ok(Number.isSafeInteger(pid) && pid > 0);
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
  }
}

async function retired(path: string) {
  if (!existsSync(path)) return;
  await new Promise<void>((resolve, reject) => {
    const watcher = watch(dirname(path), check);
    const deadline = setTimeout(() => {
      watcher.close();
      reject(Error("Guardian left its socket behind"));
    }, 15000);
    function check() {
      if (existsSync(path)) return;
      watcher.close();
      clearTimeout(deadline);
      resolve();
    }
    check();
  });
}

for (const command of [
  undefined,
  [resolve(process.argv[2] ?? "bin", "mcp-lsp-bridge")],
]) {
  const f = generate("small");
  const tools = mkdtempSync(resolve(tmpdir(), "guardian-tools-"));
  let stale: string | undefined;
  try {
    const ledger = resolve(f.root, "loads.log");
    f.write("loads.log", "");
    appendFileSync(
      resolve(f.root, target.replace(".ts", ".test.ts")),
      '\nimport {appendFileSync} from "node:fs";if(process.env.PATH?.includes("/arg0/codex-arg0-")||process.env.PATH?.includes("/.codex/tmp/arg0-macos/codex-arg0"))throw Error("shim leaked");appendFileSync("loads.log",Bun.which("guardian-probe")?.includes("/second/")?"y":"x");\n',
    );
    const base = (process.env.PATH ?? "")
      .split(":")
      .filter(
        (p) =>
          !/\/(?:arg0\/codex-arg0-[^/]+|\.codex\/tmp\/arg0-macos\/codex-arg0[A-Za-z0-9]{6})\/?$/.test(
            p,
          ),
      );
    const paths = ["first", "second"].map((name, index) => {
      const dir = resolve(tools, name);
      mkdirSync(dir);
      symlinkSync(
        index ? "/bin/echo" : "/bin/sh",
        resolve(dir, "guardian-probe"),
      );
      return [dir, ...base].join(":");
    });
    const env = { ...process.env, PATH: paths[0], GUARDIAN_SHARED: "1" };
    const launch = (id: string) => ({
      ...env,
      PATH: [
        paths[0],
        "/tmp/.codex/tmp/arg0-macos/codex-arg0" + id,
        "/tmp/arg0/codex-arg0-" + id,
      ].join(":"),
    });
    // Simulate a previous owner dying after bind, before accepting work.
    const abandoned = Bun.spawn(
      [
        ...(command ?? [
          process.execPath,
          resolve("packages/guardian/mcp-lsp-bridge.ts"),
        ]),
        "--guardian-owner",
      ],
      { cwd: f.root, env, stdout: "pipe", stderr: "inherit", timeout: 15000 },
    );
    try {
      const response = await new Response(abandoned.stdout).text();
      assert.match(response, /^ready:\/tmp\/bun-guardian-\d+\/[a-f0-9]{48}$/);
      stale = response.slice(6);
    } finally {
      if (abandoned.exitCode === null) abandoned.kill("SIGKILL");
      await abandoned.exited;
    }
    let original: Awaited<ReturnType<Client["call"]>> | undefined;
    let originalId: unknown;
    const args = { scope: "affected", files: [target], compact: true };
    await withClients(
      ["Aa123x", "xY72B2"].map(
        (id) => () => connect(f.root, command, launch(id)),
      ),
      () => connect(f.root, command, env),
      async (clients, parent) => {
        for (const count of [1, 2]) {
          if (count === 2) edit(f, "leaf", 1);
          const replies = await Promise.all(
            clients.map((c) => c.call("get_status", args)),
          );
          assert.ok(
            replies.every(
              (r) => r.status === "PASS" && r.workspaceStatus === "UNVERIFIED",
            ),
            JSON.stringify(replies),
          );
          assert.deepEqual(replies.map((r) => r.executed).sort(), [0, 1]);
          assert.deepEqual(replies.map((r) => r.providersReused).sort(), [
            false,
            true,
          ]);
          assert.equal(readFileSync(ledger, "utf8"), "x".repeat(count));
          const detail = await clients[1].call("get_details", {
            id: replies[0].id,
          });
          assert.equal(typeof detail.ownerId, "string");
          assert.equal(typeof detail.revision, "string");
          assert.equal(detail.revision, detail.fingerprint);
          assert.equal(detail.executed, replies[0].executed);
          for (const reply of replies) {
            assert.equal(reply.ownerId, detail.ownerId);
            assert.equal(reply.revision, detail.revision);
          }
          if (!original) {
            original = detail;
            originalId = replies[0].id;
          } else {
            assert.notEqual(detail.revision, original.revision);
            assert.equal(detail.ownerId, original.ownerId);
          }
        }
        await clients[0].close();
        assert.deepEqual(
          await parent.call("get_details", { id: originalId }),
          original,
        );
        await assert.rejects(parent.call("get_details", { id: "unknown" }));
        const hit = await clients[1].call("get_status", args);
        assert.equal(hit.executed, 0);
        assert.equal(hit.providersReused, true);
        assert.equal(
          (await clients[1].call("force_run", { files: [target] })).status,
          "PASS",
        );
        assert.equal(readFileSync(ledger, "utf8"), "xxx");
        await clients[1].close();
        assert.equal((await parent.call("get_status", args)).executed, 0);
      },
    );
    for (let attempt = 0; attempt < 17; attempt++) {
      const client = await connect(f.root, command, env);
      await client.close();
    }
    const successor = await connect(f.root, command, launch("Z42aJk"));
    try {
      const current = await successor.call("get_status", args);
      assert.equal(current.executed, 0);
      assert.deepEqual(
        await successor.call("get_details", { id: originalId }),
        original,
      );
      for (const alternate of [
        { ...env, PATH: paths[1] },
        { ...env, GUARDIAN_FIXTURE: "alternate" },
      ]) {
        const isolated = await connect(f.root, command, alternate);
        try {
          const result = await isolated.call("get_status", args);
          assert.equal(result.status, "PASS");
          assert.equal(result.executed, 1);
          assert.notEqual(result.ownerId, current.ownerId);
          assert.equal(result.revision, current.revision);
          await assert.rejects(
            isolated.call("get_details", { id: current.id }),
          );
          assert.equal(
            readFileSync(ledger, "utf8").at(-1),
            alternate.PATH === paths[1] ? "y" : "x",
          );
        } finally {
          await isolated.close();
        }
      }
      // Fifteen subsequent compact replies keep this ID; the sixteenth evicts it.
      for (let i = 0; i < 15; i++) {
        assert.equal((await successor.call("get_status", args)).executed, 0);
      }
      assert.equal(
        (await successor.call("get_details", { id: current.id })).revision,
        current.revision,
      );
      assert.equal((await successor.call("get_status", args)).executed, 0);
      await assert.rejects(successor.call("get_details", { id: current.id }));
    } finally {
      await successor.close();
    }
    assert.ok(stale && existsSync(stale));
    await retired(stale);
    const restarted = await connect(f.root, command, env);
    try {
      assert.equal((await restarted.call("get_status", args)).executed, 1);
    } finally {
      await restarted.close();
    }
    await retired(stale);
    const failureFixture = generate("small");
    try {
      await qualifyStartupFailures(failureFixture.root, command, env);
    } finally {
      failureFixture.cleanup();
    }
  } finally {
    f.cleanup();
    rmSync(tools, { recursive: true, force: true });
  }
}
console.log(
  "Shared source and compiled clients executed one suite per revision.",
);
