import { expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { accept } from "../../packages/opencode-guardian/src/accept";
import {
  createCodexDriver,
  type Driver,
} from "../../packages/benchmarks/field/actors";
import {
  withBroker,
  withFinalization,
} from "../../packages/benchmarks/field/broker";
import { requestScopeHash } from "../../packages/benchmarks/field/cohorts";
import { setupObserver } from "../../packages/benchmarks/field/observe";
import {
  planPairs,
  prepareSession,
} from "../../packages/benchmarks/field/schedule";
import {
  relayTeam,
  scope,
  teamClient,
} from "../../packages/benchmarks/team-relay";
import { createEffectiveInventory } from "../../packages/guardian/src/workspace/graph";

// The fixture serves both MCP dialects without starting a watcher or contacting a model.
const server = `
import {createInterface} from "node:readline";
import {appendFileSync,readFileSync} from "node:fs";
const read = name => JSON.parse(readFileSync(import.meta.dir+"/"+name,"utf8"));
const record = value => appendFileSync(import.meta.dir+"/requests",JSON.stringify(value)+"\\n");
if(process.argv[2]==="skills") process.exit(read("mode")==="fail" ? 1 : 0);
if(read("mode")==="resist") {
  process.on("SIGTERM",()=>record({method:"SIGTERM",pid:process.pid}));
  setTimeout(()=>{record({method:"watchdog"});process.exit(1)}, 10000);
}
const emit = row => console.log(JSON.stringify({jsonrpc:"2.0",...row}));
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params} = JSON.parse(line);
  record({method,params});
  const reply = result => emit({id,result});
  if(method==="initialize") reply({protocolVersion:"2024-11-05"});
  if(method==="server/discover") reply({capabilities:{tools:{},extensions:{"io.modelcontextprotocol/events":{}}}});
  if(method==="tools/list") reply({tools:["get_status","get_coverage","force_run"].map(name=>({name,inputSchema:{properties:read("mode")==="unscoped" ? {files:{}} : {files:{},scope:{}}}}))});
  if(method==="events/stream") {
    if(read("mode")==="reject") { emit({id,error:{message:"no"}}); continue; }
    const _meta = {"io.modelcontextprotocol/subscriptionId":id};
    emit({method:"notifications/events/active",params:{_meta,truncated:true}});
    emit({method:"notifications/events/event",params:{_meta,name:params.name,eventId:"1234567890abcdef",data:read("evidence")}});
  }
  if(method==="tools/call") {
    if(read("mode")==="reject-call") { emit({id,error:{message:"call rejected"}}); continue; }
    if(read("mode")==="invalid-call") { reply({structuredContent:null}); continue; }
    const value = read("evidence");
    if(params.name==="get_coverage") Object.assign(value,{scope:"targeted",complete:true,uncoveredLines:{}});
    reply({structuredContent:value,content:[{type:"text",text:JSON.stringify(value)}]});
  }
}
`;

type Task = Parameters<Driver["turn"]>[0];
function host() {
  const pair = planPairs("pilot", 3).find((p) => p.scenario === "coverage")!;
  const fixture = prepareSession(pair, "guardian");
  const { root, cache } = fixture;
  try {
    const guardian = join(cache, "guardian.ts");
    writeFileSync(guardian, "#!" + Bun.which("bun") + "\n" + server, {
      mode: 0o755,
    });
    const setMode = (mode: string) =>
      writeFileSync(join(cache, "mode"), JSON.stringify(mode));
    const inventory = createEffectiveInventory(root);
    const evidence = (status: string) =>
      writeFileSync(
        join(cache, "evidence"),
        JSON.stringify({
          ownerId: "fixture",
          generation: 1,
          verifiedGeneration: 1,
          scope: "affected",
          selected: 1,
          pending: false,
          workspaceStatus: "UNVERIFIED",
          revision: inventory.scan().fingerprint,
          status,
        }),
      );
    const requests = () =>
      readFileSync(join(cache, "requests"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    const task: Task = {
      fixture,
      observer: setupObserver(fixture, pair.key),
      signal: AbortSignal.timeout(15000),
      role: "editor",
      arm: "guardian",
      scenario: "coverage",
      prompt: "offline",
    };
    setMode("ready");
    evidence("PASS");
    return {
      task,
      guardian,
      setMode,
      evidence,
      requests,
      [Symbol.dispose]: fixture.cleanup,
    };
  } catch (error) {
    fixture.cleanup();
    throw error;
  }
}
test("guardian-accept preserves child failures and rejects stale signoff only for changed inputs", async () => {
  using env = host();
  const { guardian, task, requests } = env;
  const previous = process.env.GUARDIAN_EXECUTABLE;
  using _cwd = spyOn(process, "cwd").mockReturnValue(task.fixture.root);
  const run = (code: string) =>
    accept([process.execPath, "-e", code], task.signal);
  try {
    process.env.GUARDIAN_EXECUTABLE = guardian;
    await expect(accept([], task.signal)).rejects.toThrow("Expected --");
    expect(await run("process.exit(7)")).toBe(7);
    expect(await run("process.exit(0)")).toBe(0);
    const path = join(task.fixture.root, "added.ts");
    expect(
      await run(
        `await Bun.write(${JSON.stringify(path)}, "export const added = 1;")`,
      ),
    ).toBe(1);
    expect(
      requests().filter((row) => row.method === "tools/call"),
    ).toMatchObject([
      {
        params: {
          name: "get_status",
          arguments: { scope: "affected", files: ["added.ts"] },
        },
      },
    ]);
    expect(
      requests().filter((row) => row.method === "notifications/cancelled"),
    ).toHaveLength(3);
  } finally {
    if (previous === undefined) delete process.env.GUARDIAN_EXECUTABLE;
    else process.env.GUARDIAN_EXECUTABLE = previous;
  }
}, 30000);

const actor: Driver = {
  async turn({ role }) {
    return {
      role,
      message: "done",
      status: "complete",
      usage: null,
      receipts: [],
      fallback: false,
    };
  },
};
test("passive owner streams publish matching evidence, cancel on close and clear rejected subscriptions", async () => {
  using env = host();
  const { guardian, task, setMode, requests } = env;
  const { fixture, signal } = task;
  const mailbox = join(fixture.cache, "receipts");
  const driver = createCodexDriver({ guardian });
  const passive = withBroker(driver, guardian);
  const managed = withFinalization(driver, guardian);
  for (const wrapper of [driver, passive, managed]) {
    expect(await wrapper.setup!(fixture, "cli", signal)).toBeUndefined();
    setMode("fail");
    await expect(wrapper.setup!(fixture, "guardian", signal)).rejects.toThrow(
      "Guardian setup failed",
    );
  }
  setMode("ready");
  const disconnect = await driver.setup!(fixture, "guardian", signal);
  await disconnect?.();
  const close = await passive.setup!(fixture, "guardian", signal);
  await close?.();
  expect(JSON.parse(readFileSync(mailbox, "utf8"))).toMatchObject({
    status: "PASS",
    roles: ["editor", "reviewer", "verifier", "signoff"],
  });
  expect(requests().at(-1)).toMatchObject({
    method: "notifications/cancelled",
    params: { requestId: 1 },
  });
  setMode("resist");
  const stop = await passive.setup!(fixture, "guardian", signal);
  await stop?.();
  const terminated = requests().at(-1);
  expect(terminated.method).toBe("SIGTERM");
  expect(() => process.kill(terminated.pid, 0)).toThrow();
  setMode("reject");
  await expect(passive.setup!(fixture, "guardian", signal)).rejects.toThrow(
    "Guardian stream rejected",
  );
  expect(existsSync(mailbox)).toBe(false);
}, 30000);

test.each([true, false])(
  "managed checkpoints measure actual calls and reuse signoff with control enabled: %s",
  async (instrumented) => {
    using env = host();
    const { guardian, task, evidence, requests, setMode } = env;
    const { fixture, signal } = task;
    if (!instrumented) setMode("unscoped");
    const waits: string[] = [],
      measured: unknown[] = [];
    const driver = withFinalization(
      actor,
      guardian,
      instrumented
        ? {
            splitEdits: true,
            coverage: (value) => measured.push(value),
            toolWait: (name) => waits.push(name),
          }
        : undefined,
    );
    expect(
      (await driver.turn({ ...task, arm: "cli" })).lifecycle,
    ).toBeUndefined();
    const close = await driver.setup!(fixture, "guardian", signal);
    try {
      expect(readFileSync(join(fixture.root, "AGENTS.md"), "utf8")).toContain(
        "Host-managed verification",
      );
      writeFileSync(join(fixture.root, "added.ts"), "export const a = 1;");
      evidence("PASS");
      const phases: string[] = [];
      let now = 0;
      using _clock = spyOn(performance, "now").mockImplementation(
        () => (now += 37),
      );
      const [result, signoff] = await Promise.all([
        driver.turn({
          ...task,
          progress: (phase) => phases.push(phase),
        }),
        driver.turn({ ...task, role: "signoff" }),
      ]);
      expect(phases).toEqual(["boundary"]);
      expect(result.lifecycle).toEqual({
        role: "editor",
        reason: "handoff",
        success: true,
        reused: false,
      });
      expect(signoff.lifecycle).toMatchObject({
        reason: "finalize",
        success: true,
        reused: true,
      });
      expect(waits).toEqual(instrumented ? ["get_coverage", "get_status"] : []);
      expect(measured).toMatchObject(
        instrumented ? [{ scope: "targeted", complete: true }] : [],
      );
      for (const value of measured) {
        expect(value).not.toHaveProperty("started");
        expect(value).not.toHaveProperty("finished");
        expect(value).not.toHaveProperty("scopeHash");
      }
      expect(
        requests()
          .filter((r) => r.method === "tools/call")
          .map((r) => r.params.arguments),
      ).toEqual([
        { files: ["added.ts"] },
        instrumented
          ? { scope: "affected", files: ["added.ts"] }
          : { files: ["added.ts"] },
      ]);
      const observed = task.observer
        .collect()
        .events.filter((event) => event.provider === "status");
      expect(
        observed.map(({ requestId, unit, start, end }) => ({
          requestId,
          unit,
          duration: end - start,
        })),
      ).toEqual([
        {
          requestId: "host-editor-targeted",
          unit: requestScopeHash("get_coverage", undefined, ["added.ts"]),
          duration: 37,
        },
        {
          requestId: "host-editor-affected",
          unit: requestScopeHash(
            "get_status",
            instrumented ? "affected" : undefined,
            ["added.ts"],
          ),
          duration: 37,
        },
      ]);
    } finally {
      await close?.();
    }
    await expect(driver.turn(task)).rejects.toThrow("Missing Guardian session");
  },
  30000,
);

test.each(["reject-call", "invalid-call"])(
  "managed checkpoints record unsuccessful wire calls: %s",
  async (mode) => {
    using env = host();
    const { guardian, task, setMode, requests } = env;
    const { fixture, signal } = task;
    const driver = withFinalization(actor, guardian);
    const close = await driver.setup!(fixture, "guardian", signal);
    try {
      writeFileSync(join(fixture.root, "added.ts"), "export const a = 1;");
      setMode(mode);
      let now = 0;
      using _clock = spyOn(performance, "now").mockImplementation(
        () => (now += 37),
      );
      await driver.turn(task);
      const calls = requests().filter((row) => row.method === "tools/call");
      expect(calls).toHaveLength(1);
      const rows = task.observer
        .collect()
        .events.filter((event) => event.provider === "status");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        outcome: "unknown",
        requestId: "host-editor-targeted",
      });
      expect(rows[0]!.end - rows[0]!.start).toBe(37);
    } finally {
      await close?.();
    }
  },
  30000,
);

test("concurrent managed edits share a boundary and failed evidence blocks signoff", async () => {
  using env = host();
  const { guardian, task, evidence } = env;
  const { fixture, signal } = task;
  const driver = withFinalization(actor, guardian);
  const close = await driver.setup!(fixture, "guardian", signal);
  try {
    const concurrent = { ...task, scenario: "concurrent" } as const;
    writeFileSync(join(fixture.root, "a.ts"), "export const a = 1;");
    expect((await driver.turn(concurrent)).lifecycle).toBeUndefined();
    writeFileSync(join(fixture.root, "b.ts"), "export const b = 1;");
    evidence("FAIL");
    const handoff = await driver.turn({ ...concurrent, role: "reviewer" });
    expect(handoff.lifecycle?.success).toBe(false);
    expect(handoff.message).toContain("has not accepted");
    const signoff = await driver.turn({ ...concurrent, role: "signoff" });
    expect(signoff).toMatchObject({
      status: "incomplete",
      reason: "driver",
      lifecycle: { success: false },
    });
  } finally {
    await close?.();
  }
}, 30000);

test("team relay exposes only fixed-scope status and opaque detail lookups", async () => {
  using env = host();
  const client = await teamClient(
    env.task.fixture.root,
    undefined,
    env.guardian,
  );
  const call = (id: number, name: string, args: object) => ({
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
  const input = [
    { id: 1, method: "initialize" },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    { id: 3, method: "ping" },
    call(4, "get_status", scope),
    call(5, "get_details", { id: "ref" }),
    call(6, "get_status", { ...scope, files: ["other.ts"] }),
    call(7, "get_details", { id: "ref", extra: true }),
    call(8, "force_run", {}),
    { id: 9, method: "server/discover" },
  ];
  const replies: string[] = [];
  await relayTeam(
    client,
    Readable.from(input.map((row) => JSON.stringify(row) + "\n")),
    (line) => replies.push(line),
  );
  const rows = replies.map((line) => JSON.parse(line));
  expect(rows.map((row) => row.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
  expect(rows[0].result.serverInfo.name).toBe("guardian-team");
  expect(rows[1].result.tools.map((t: { name: string }) => t.name)).toEqual([
    "get_status",
    "get_details",
  ]);
  expect(rows[2].result).toEqual({});
  for (const row of rows.slice(3, 5))
    expect(JSON.parse(row.result.content[0].text).status).toBe("PASS");
  for (const row of rows.slice(5))
    expect(row.error).toEqual({ code: -32602, message: "Rejected team call" });
  expect(
    env
      .requests()
      .filter((r) => r.method === "tools/call")
      .map((r) => r.params),
  ).toEqual([
    { name: "get_status", arguments: scope },
    { name: "get_details", arguments: { id: "ref" } },
  ]);
}, 30000);
