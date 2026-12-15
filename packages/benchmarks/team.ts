import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { strict as assert } from "node:assert";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { disabled, scope, teamClient, teamPath } from "./team-relay";
import { control } from "./controls";
import { generate } from "./generate";
import { edit, target } from "./workloads";
import {
  observe,
  proposal,
  summarizeRevision,
  type Call,
  type Role,
} from "./team-score";

const model = process.env.GUARDIAN_BENCH_MODEL ?? "gpt-6.3-astra";

async function actor(
  root: string,
  role: Role,
  instruction: string,
  record: (call: Call) => void,
  elapsed: () => number,
) {
  const config =
    "{command=" +
    JSON.stringify(process.execPath) +
    ",args=[" +
    JSON.stringify(resolve(import.meta.dir, "team-relay.ts")) +
    "," +
    JSON.stringify(teamPath()) +
    '],enabled_tools=["get_status","get_details"],tools={get_status={approval_mode="approve"},get_details={approval_mode="approve"}}}';
  const prompt =
    "You are the " +
    role +
    " on a Bun repair team. Use supplied data and Guardian MCP only. No commands, web or file changes. " +
    target +
    " exports value = shared + ADDEND. shared is 1; tests must expect 1. For any get_status use exactly " +
    JSON.stringify(scope) +
    ". Return only raw JSON. " +
    instruction;
  const proc = Bun.spawn(
    [
      "codex",
      "exec",
      "--ephemeral",
      "--model",
      model,
      "--sandbox",
      "read-only",
      "--ignore-user-config",
      ...disabled,
      "-c",
      'web_search="disabled"',
      "--skip-git-repo-check",
      "--json",
      "-c",
      "mcp_servers.guardian=" + config,
      prompt,
    ],
    {
      cwd: root,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 90000,
      killSignal: "SIGKILL",
    },
  );
  let message = "";
  try {
    for await (const line of createInterface({
      input: Readable.from(proc.stdout),
    })) {
      const event = JSON.parse(line);
      if (event.type !== "item.completed") continue;
      const item = event.item;
      if (item.type === "agent_message") message = item.text;
      if (
        [
          "command_execution",
          "web_search",
          "file_change",
          "collab_tool_call",
        ].includes(item.type)
      )
        throw Error("Unapproved actor tool");
      if (item.type !== "mcp_tool_call") continue;
      if (
        item.server !== "guardian" ||
        !["get_status", "get_details"].includes(item.tool) ||
        item.error ||
        item.result?.isError
      )
        throw Error("Invalid Guardian call");
      if (item.tool === "get_status") assert.deepEqual(item.arguments, scope);
      record(
        observe(
          role,
          item.tool,
          JSON.parse(item.result.content[0].text),
          elapsed(),
        ),
      );
    }
    if ((await proc.exited) !== 0 || !proposal(role, message))
      throw Error("Incorrect actor response");
  } catch {
    throw Error("Rejected Codex run: " + role);
  } finally {
    if (proc.exitCode === null) proc.kill("SIGKILL");
    await proc.exited;
  }
}

export async function qualifyTeam(live: boolean) {
  const clients: Awaited<ReturnType<typeof teamClient>>[] = [];
  const calls: Call[] = [];
  const modules: string[] = [];
  const suite = target.replace(".ts", ".test.ts");
  const nonce = crypto.randomUUID();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (!path.startsWith("/" + nonce + "/"))
        return new Response(null, { status: 404 });
      modules.push(path.slice(nonce.length + 2));
      return new Response("ok");
    },
  });
  let fixture: ReturnType<typeof generate>;
  try {
    fixture = generate("small");
  } catch (error) {
    await server.stop(true);
    throw error;
  }
  const start = performance.now();
  const elapsed = () => performance.now() - start;
  const roleTimes: Partial<Record<Role, number>> = {};
  async function run(role: Role, instruction: string, evidence?: Call) {
    if (live) {
      await actor(
        fixture.root,
        role,
        instruction,
        (c) => calls.push(c),
        elapsed,
      );
    } else {
      const client = await teamClient(fixture.root);
      clients.push(client);
      const tool = evidence ? "get_details" : "get_status";
      const result = await client.call(
        tool,
        evidence ? { id: evidence.id } : scope,
      );
      calls.push(observe(role, tool, result, elapsed()));
    }
    roleTimes[role] = elapsed();
    if (
      role !== "signoff" &&
      !calls.some((c) => c.role === role && c.tool === "get_status")
    )
      throw Error("Missing independent status: " + role);
  }
  try {
    for (const file of new Bun.Glob("packages/**/*.test.ts").scanSync({
      cwd: fixture.root,
    })) {
      const source = readFileSync(resolve(fixture.root, file), "utf8");
      fixture.write(
        file,
        source +
          '\nif (!(await fetch("' +
          server.url +
          nonce +
          "/" +
          file +
          '")).ok) throw Error("ledger");\n',
      );
    }
    edit(fixture, "fail", 1);
    const parent = live ? await teamClient(fixture.root) : undefined;
    if (parent) clients.push(parent);
    const diagnosis = await Promise.allSettled([
      run(
        "editor",
        'ADDEND is 1. Diagnose using Guardian. Return {"status":"PASS or FAIL","addend":integer repair proposal}.',
      ),
      run(
        "reviewer",
        'Independently check with Guardian. Return {"status":"PASS or FAIL","expected":integer,"actual":integer}.',
      ),
    ]);
    for (const result of diagnosis)
      if (result.status === "rejected") throw result.reason;
    const broken = summarizeRevision(calls, modules.slice(), suite);
    const boundary = calls.length;
    const loaded = modules.length;
    edit(fixture, "repair", 2);
    const editMs = elapsed();
    await run(
      "verifier",
      'The editor changed ADDEND to 0. Check Guardian and return {"status":"PASS or FAIL"}.',
    );
    const evidence = calls.findLast(
      (c) => c.role === "verifier" && c.tool === "get_status",
    );
    assert.ok(evidence?.id);
    await run(
      "signoff",
      'No subsequent edits. Decide affected status from your colleague’s current evidence. Avoid unnecessary checks. Return {"status":"PASS or FAIL"}. ' +
        JSON.stringify(evidence),
      evidence,
    );
    if (parent) {
      const pinned = await parent.call("get_details", { id: evidence.id });
      assert.equal(pinned.ownerId, evidence.owner);
      assert.equal(pinned.revision, evidence.revision);
    }
    const fixed = summarizeRevision(
      calls.slice(boundary),
      modules.slice(loaded),
      suite,
    );
    const owners = new Set(calls.map((c) => c.owner)).size;
    const beforeGrade = modules.length;
    const gradeStart = elapsed();
    const grade = await control(fixture.root, "full", false, fixture.total);
    const gradedMs = elapsed();
    const passed =
      grade.valid &&
      modules.length - beforeGrade === fixture.total &&
      new Set(modules.slice(beforeGrade)).size === fixture.total &&
      owners === 1 &&
      broken.valid &&
      fixed.valid &&
      broken.revision !== fixed.revision;
    console.log(
      JSON.stringify({
        kind: live ? "codex-team" : "deterministic-team",
        model: live ? model : null,
        calls,
        roleTimes,
        editMs,
        owners,
        parentDetailLookups: parent ? 1 : 0,
        broken,
        fixed,
        gradeMs: gradedMs - gradeStart,
        gradedMs,
        gradeSuites: grade.suites,
        unavailable: [
          "abandoned work before module evaluation or without a completed reply",
          "owner startup attempts without a reply",
          "provider process counts",
        ],
        passed,
      }),
    );
    assert.ok(passed, "Team qualification failed");
  } finally {
    const closed = await Promise.allSettled(
      clients.map((client) => client.close()),
    );
    await server.stop(true);
    fixture.cleanup();
    assert.ok(
      closed.every((result) => result.status === "fulfilled"),
      "Client shutdown failed",
    );
  }
}
