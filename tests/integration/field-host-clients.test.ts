import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createCodexDriver,
  execute,
  IsolationError,
  type Driver,
} from "../../packages/benchmarks/field/actors";
import { setupObserver } from "../../packages/benchmarks/field/observe";
import {
  createOpenCodeDriver,
  openCodeStream,
  shellCategory,
} from "../../packages/benchmarks/field/opencode";
import {
  planPairs,
  prepareSession,
} from "../../packages/benchmarks/field/schedule";

type Task = Parameters<Driver["turn"]>[0];

async function withHost(
  script: string,
  run: (task: Task, executable: string) => Promise<void>,
) {
  const pair = planPairs("pilot", 8).find((p) => p.scenario === "coverage")!;
  const fixture = prepareSession(pair, "guardian");
  try {
    const executable = join(fixture.cache, "offline.ts");
    writeFileSync(executable, "#!" + Bun.which("bun") + "\n" + script, {
      mode: 0o755,
    });
    await run(
      {
        fixture,
        signal: AbortSignal.timeout(15000),
        role: "editor",
        arm: "guardian",
        scenario: pair.scenario,
        observer: setupObserver(fixture, pair.key),
        prompt: "review",
      },
      executable,
    );
  } finally {
    fixture.cleanup();
  }
}

const codex = `
const prompt = await Bun.stdin.text();
const args = process.argv.slice(2);
const emit = row => console.log(JSON.stringify(row));
const item = data => emit({type:"item.completed", item:data});
const status = {id:"s",type:"mcp_tool_call",server:"guardian",tool:"get_status"};
emit({type:"turn.started"});
if (prompt === "review") {
  await Bun.write(process.env.HOME+"/launch",JSON.stringify({args,home:process.env.CODEX_HOME}));
  emit({type:"item.started",item:status});
  item({...status,arguments:{scope:"affected"},result:{structuredContent:{status:"PASS"}}});
  item({...status,id:"s2",result:{content:[{text:'{"status":"FAIL"}'}]}});
  item({...status,id:"bad",result:{content:[{text:"{"}]}});
  for (const command of ["guardian skills list","bun test","ls"])
    item({type:"command_execution",id:command,command,aggregated_output:"visible"});
  item({type:"agent_message",text:"reviewed"});
  process.stdout.write(JSON.stringify({type:"turn.completed",usage:{input_tokens:9,cached_input_tokens:3,output_tokens:1}}));
} else if (prompt === "mcp") item(status);
else if (prompt === "skill") item({type:"command_execution",command:"cat .agents/skills/a"});
`;

test("Codex isolates launch settings, observes scoped results and rejects unapproved tools", async () => {
  await withHost(codex, async (task, executable) => {
    const { fixture, observer } = task;
    const options = {
      executable,
      guardian: join(fixture.cache, "guardian"),
      codexHome: fixture.home,
    };
    const driver = createCodexDriver({
      ...options,
      delivered: (_, raw) =>
        typeof raw === "string" ? { text: raw, truncated: false } : null,
    });
    const result = await driver.turn(task);
    expect(result).toMatchObject({
      status: "complete",
      message: "reviewed",
      usage: { input: 9, cachedInput: 3, output: 1 },
      fallback: true,
    });
    expect(result.receipts.map((r) => r.category)).toEqual([
      "verification",
      "verification",
      "verification",
      "skill",
      "verification",
      "mixed",
    ]);
    expect(result.receipts.at(-1)?.visibility).toBe("visible");
    const launch = JSON.parse(
      readFileSync(join(fixture.home, "launch"), "utf8"),
    );
    expect(launch.home).toBe(fixture.home);
    expect(launch.args).toContain("--ignore-user-config");
    expect(launch.args).toContain(
      "mcp_servers.guardian.command=" + JSON.stringify(options.guardian),
    );
    expect(
      observer.collect().events.map((e) => [e.unit, e.outcome, e.revision]),
    ).toEqual([
      ["affected", "pass", observer.snapshot()],
      ["workspace", "fail", ""],
    ]);
    await expect(
      driver.turn({ ...task, arm: "cli", prompt: "mcp" }),
    ).rejects.toThrow(IsolationError);
    await expect(driver.turn({ ...task, prompt: "skill" })).rejects.toThrow(
      IsolationError,
    );
    await expect(
      createCodexDriver({ ...options, codexHome: "relative" }).turn(task),
    ).rejects.toThrow("isolated Codex home");
    expect(
      await driver.turn({ ...task, arm: "cli", prompt: "missing" }),
    ).toMatchObject({ status: "incomplete", reason: "missing-result" });
    const controller = new AbortController();
    const interrupted = execute(
      [
        Bun.which("bun")!,
        "-e",
        'console.log("ready"); for await(const _ of Bun.stdin){}',
      ],
      fixture,
      controller.signal,
      {},
      undefined,
      () => controller.abort(Error("stop")),
    );
    await expect(interrupted).rejects.toThrow("stop");
  });
}, 30000);

const openCode = `
const fs = require("node:fs");
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
const cache = process.env.XDG_CACHE_HOME;
const args = process.argv.slice(2);
if(args.includes("delete")) {
  fs.appendFileSync(cache+"/deleted",args.at(-1)+"\\n");
  process.exit(args.at(-1)==="failed" ? 1 : 0);
}
const sessionID = await Bun.stdin.text();
fs.writeFileSync(cache+"/launch",JSON.stringify({args,config,fetch:process.env.OPENCODE_DISABLE_MODELS_FETCH}));
const emit = (type,part) => console.log(JSON.stringify({type,part,sessionID}));
const tokens = {input:9,output:3,reasoning:1,cache:{read:1,write:0}};
emit("step_start",{});
if (config.mcp.guardian) {
  const log = config.mcp.guardian.command[3];
  fs.appendFileSync(log,JSON.stringify({id:"verified",scope:"affected",result:{status:"PASS"},revision:"snapshot"})+"\\n");
}
if(sessionID==="invalid") emit("tool_use",{tool:"foreign",id:"bad",state:{}});
emit("tool_use",{tool:"read",id:"a",state:{input:{filePath:"test.log"},status:"completed",output:"ok",time:{start:1,end:4}}});
emit("step_finish",{tokens,reason:"tool-calls"});
emit("step_start",{});
emit("text",{text:"done"});
emit("step_finish",{tokens,reason:"stop"});
if(config.plugins) {
  const {trace} = config.plugins[0].options;
  const row = (step,items)=>JSON.stringify({step,items,session:sessionID});
  const item = {id:"a",digest:Bun.SHA256.hash("ok","hex"),bytes:2};
  if(sessionID==="missing") fs.unlinkSync(trace);
  else if(sessionID==="null-item") fs.writeFileSync(trace,[row(1,[]),row(2,[null])].join("\\n"));
  else fs.writeFileSync(trace,[row(1,[]),row(2,[item]),sessionID==="corrupt"?"{":""].join("\\n"));
}
`;

test("OpenCode separates status from dispatch, isolates qualification and deletes each session once", async () => {
  await withHost(openCode, async (task, executable) => {
    const options = {
      executable,
      guardian: join(task.fixture.cache, "guardian"),
      qualificationPort: 1234,
    };
    const driver = createOpenCodeDriver({
      ...options,
      plugin: "offline",
      mode: "managed",
    });
    const result = await driver.turn(task);
    expect(result).toMatchObject({
      status: "complete",
      dispatchUnknown: false,
      message: "done",
      fallback: true,
    });
    expect(result.timeline?.[1]?.deliveries[0]).toMatchObject({
      durationMs: 3,
      category: "readback",
    });
    expect(task.observer.collect().events).toMatchObject([
      {
        requestId: "verified",
        revision: "snapshot",
        unit: "affected",
        outcome: "pass",
      },
    ]);
    const read = (name: string) =>
      readFileSync(join(task.fixture.cache, name), "utf8");
    const launch = JSON.parse(read("launch"));
    expect(launch.args).toContain("fixture/probe");
    expect(launch.fetch).toBe("1");
    expect(launch.config).toMatchObject({
      permission: {
        external_directory: "deny",
        task: "deny",
        webfetch: "deny",
      },
      enabled_providers: ["fixture"],
      provider: {
        fixture: { options: { baseURL: "http://127.0.0.1:1234/v1" } },
      },
    });
    expect(launch.config.plugins[0].options.mode).toBe("managed");
    const plain = createOpenCodeDriver(options);
    expect(
      (await plain.turn({ ...task, arm: "cli", prompt: "plain" })).timeline,
    ).toBeUndefined();
    expect(JSON.parse(read("launch")).config.mcp).toEqual({});
    await expect(plain.turn({ ...task, prompt: "invalid" })).rejects.toThrow(
      IsolationError,
    );
    await expect(plain.turn({ ...task, prompt: "failed" })).rejects.toThrow(
      "cleanup failed",
    );
    for (const prompt of ["corrupt", "null-item", "missing"])
      expect((await driver.turn({ ...task, prompt })).dispatchUnknown).toBe(
        true,
      );
    expect(read("deleted").trim().split("\n")).toEqual([
      "review",
      "plain",
      "invalid",
      "failed",
      "corrupt",
      "null-item",
      "missing",
    ]);
  });
}, 30000);

test("OpenCode classifies edit effectiveness and rejects malformed usage and tool evidence", () => {
  expect(
    [
      null,
      "bun -e 'assert(true)'",
      "cd /tmp && guardian skills list",
      "export A=1",
      "custom",
    ].map(shellCategory),
  ).toEqual(["mixed", "verification", "skill", "other", "mixed"]);
  let revision = "first";
  const stream = openCodeStream({
    role: "editor",
    arm: "guardian",
    clock: () => 1,
    fixtureDigest: "fixture",
    observer: {
      snapshot: () => revision,
      status: () => {
        throw Error("Invalid status must not be observed");
      },
    },
  });
  const tool = (id: string, name: string, state: object = {}) =>
    stream.accept({ type: "tool_use", part: { id, tool: name, state } });
  expect(() => stream.accept(null)).toThrow("Invalid OpenCode event");
  expect(() => stream.accept({ type: "tool_use", part: {} })).toThrow(
    "Invalid OpenCode tool event",
  );
  stream.accept({ type: "step_start", part: {} });
  revision = "changed";
  tool("one", "edit");
  tool("two", "patch");
  tool("three", "skill");
  tool("four", "execute", {
    metadata: {
      toolCalls: [null, { tool: "search" }, { tool: "local" }],
      content: [{ type: "image" }],
    },
  });
  tool("five", "execute", {
    status: "completed",
    output: "{",
    metadata: {
      toolCalls: [
        { tool: "guardian.get_status", status: "completed", input: {} },
      ],
    },
  });
  tool("six", "execute", { metadata: { toolCalls: [{ tool: "search" }] } });
  tool("seven", "bash", { input: { command: "cat run.log" } });
  stream.accept({ type: "error" });
  stream.accept({
    type: "step_finish",
    part: {
      tokens: {
        input: -1,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
    },
  });
  stream.accept({ type: "step_start", part: {} });
  stream.accept({ type: "step_finish", part: { reason: "stop" } });
  const result = stream.finish(0);
  expect(result).toMatchObject({
    status: "incomplete",
    usage: null,
    fallback: true,
  });
  expect(result.edits.map((e) => [e.tool, e.effective])).toEqual([
    ["edit", true],
    ["patch", false],
    ["bash", false],
  ]);
  expect(result.receipts.map((r) => r.category)).toEqual([
    "other",
    "other",
    "skill",
    "mixed",
    "verification",
    "other",
    "verification",
  ]);
});
