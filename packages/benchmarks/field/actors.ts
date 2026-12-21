import { benchLintArgs } from "../generate";
import { connect } from "../../../tests/integration/mcp-client";
import { isAbsolute } from "node:path";
import { dirname, join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import type { Role } from "../team-score";
import type { Arm, Fixture, Scenario } from "./contract";
import { observeCodex, type Receipt } from "./delivery";
import { evidenceScope } from "./cohorts";
import { isRecord, type Usage } from "./usage";
import type { setupObserver } from "./observe";

export class IsolationError extends Error {}

import type { StepCost } from "./timeline";
export interface TurnProgress {
  phase:
    "launch" | "stream" | "step" | "tool" | "finish" | "cleanup" | "boundary";
  firstEventMs?: number;
  cleanupStartMs?: number;
  boundaryStartMs?: number;
  totalMs?: number;
  observedUsage?: Usage;
  completedSteps: number;
  elapsedMs: number;
}
export interface RoleResult {
  progress?: TurnProgress;
  lifecycle?: {
    reason: "handoff" | "finalize";
    role: Role;
    reused: boolean;
    success: boolean;
  };
  edits?: {
    step: number;
    tool: string;
    revision: string;
    effective: boolean;
  }[];
  instructions?: number;
  cleanupMs?: number;
  timeline?: StepCost[];
  dispatchUnknown?: boolean;
  jsonlTokens?: number | null;
  role: Role;
  status: "complete" | "incomplete";
  usage: Usage | null;
  receipts: Receipt[];
  fallback: boolean;
  reason?: "deadline" | "driver" | "missing-result" | "isolation";
}
interface Task {
  progress?: (phase: TurnProgress["phase"], usage?: Usage) => void;
  startMs?: number;
  role: Role;
  arm: Arm;
  scenario: Scenario;
  fixture: Fixture;
  signal: AbortSignal;
  prompt: string;
  observer: ReturnType<typeof setupObserver>;
}
export interface Driver {
  setup?: (
    fixture: Fixture,
    arm: Arm,
    signal: AbortSignal,
  ) => Promise<void | (() => Promise<void>)>;
  turn: (task: Task) => Promise<RoleResult & { message: string }>;
}

export async function execute(
  args: string[],
  f: Fixture,
  signal: AbortSignal,
  env: NodeJS.ProcessEnv = {},
  input?: string,
  onLine?: (value: string) => void,
) {
  signal.throwIfAborted();
  const child = Bun.spawn(args, {
    cwd: f.root,
    detached: true,
    env: {
      HOME: f.home,
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      XDG_CACHE_HOME: f.cache,
      ...env,
    },
    stdin: input ? new Blob([input]) : "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  let stopped = false,
    cleanupFailed = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") {
        cleanupFailed = true;
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    }
  }
  function verifyCleanup() {
    if (!cleanupFailed) return;
    // Darwin can report EPERM while the group leader is exiting but not reaped.
    try {
      process.kill(-child.pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    }
    throw new IsolationError("Could not stop child process group");
  }
  signal.addEventListener("abort", stop, { once: true });
  try {
    const done = child.exited.finally(stop);
    let pending = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      if (!onLine) continue;
      const lines = (pending + decoder.decode(chunk, { stream: true })).split(
        "\n",
      );
      pending = lines.pop()!;
      for (const line of lines) if (line) onLine(line);
    }
    if (pending) onLine?.(pending);
    const code = await done;
    signal.throwIfAborted();
    return { code };
  } finally {
    signal.removeEventListener("abort", stop);
    if (child.exitCode === null) stop();
    await child.exited;
    verifyCleanup();
  }
}

type Client = Parameters<typeof observeCodex>[1];
export function createCodexDriver({
  guardian,
  delivered,
  executable,
  codexHome,
}: {
  guardian: string;
  executable?: string;
  codexHome?: string;
  delivered?: Client["delivered"];
}): Driver {
  function path(f: Fixture) {
    return [
      f.cache,
      join(f.root, "node_modules/.bin"),
      "/opt/homebrew/bin",
      "/usr/bin",
      "/bin",
    ].join(":");
  }
  return {
    async setup(f, arm, signal) {
      if (
        arm === "guardian" &&
        (await execute([guardian, "skills", "setup"], f, signal)).code !== 0
      )
        throw Error("Guardian setup failed");
      if (arm === "guardian") {
        const client = await connect(f.root, [guardian], {
          HOME: f.home,
          TMPDIR: process.env.TMPDIR,
          PATH: path(f) + ":" + dirname(guardian),
          GUARDIAN_SHARED: "1",
        });
        return client.close;
      }
    },
    async turn({ role, fixture: f, signal, arm, prompt, observer }) {
      const args = [
        "codex",
        "exec",
        "--ephemeral",
        "--ignore-user-config",
        "--sandbox",
        "workspace-write",
        "--add-dir",
        f.cache,
        "--skip-git-repo-check",
        "--json",
        "-m",
        "gpt-6.3-astra",
        "-c",
        'model_reasoning_effort="low"',
        "-c",
        'web_search="disabled"',
        "-c",
        'history.persistence="none"',
      ];
      for (const feature of [
        "plugins",
        "apps",
        "multi_agent",
        "multi_agent_v2",
        "memories",
        "code_mode",
      ])
        args.push("--disable", feature);
      const home = codexHome ?? process.env.CODEX_HOME;
      if (!home || !isAbsolute(home))
        throw new IsolationError("Missing isolated Codex home");
      const env = { PATH: path(f), CODEX_HOME: home };
      if (arm === "guardian") {
        env.PATH += ":" + dirname(guardian);
        args.push(
          "-c",
          "mcp_servers.guardian.command=" + JSON.stringify(guardian),
          "-c",
          'mcp_servers.guardian.env.GUARDIAN_SHARED="1"',
          "-c",
          "mcp_servers.guardian.cwd=" + JSON.stringify(f.root),
        );
      }
      const events: unknown[] = [],
        starts = new Map<string, string>();
      let message = "",
        complete = false;
      const result = await execute(
        [executable ?? Bun.which("codex") ?? "codex", ...args, "-"],
        f,
        signal,
        env,
        prompt,
        (line) => {
          const event = JSON.parse(line);
          events.push(event);
          if (event.type === "turn.completed") complete = true;
          const item = event.item;
          if (!item) return;
          if (
            item.type === "mcp_tool_call" &&
            (arm === "cli" || item.server !== "guardian")
          )
            throw new IsolationError("Unexpected MCP");
          if (/\.(agents|codex)\/skills\//.test(item.command ?? ""))
            throw new IsolationError("Unexpected global skill");
          if (event.type === "item.started" && item.tool === "get_status")
            starts.set(item.id, observer.snapshot());
          if (event.type !== "item.completed") return;
          if (item.type === "agent_message") message = item.text;
          if (item.tool === "get_status") {
            let value =
              item.result?.structured_content ?? item.result?.structuredContent;
            if (!value && item.result?.content?.[0]?.text)
              try {
                value = JSON.parse(item.result.content[0].text);
              } catch {}
            if (isRecord(value))
              observer.status(
                role,
                item.id,
                evidenceScope(
                  item.tool,
                  item.arguments?.scope,
                  item.arguments?.files,
                ),
                value,
                starts.get(item.id) ?? "",
              );
          }
        },
      );
      const observed = observeCodex(events, {
        recipient: role,
        turn: role,
        delivered,
        classify(item) {
          if (item.type === "mcp_tool_call") return "verification";
          const cmd = String(item.command);
          if (/guardian skills/.test(cmd)) return "skill";
          if (
            /\b(?:bun (?:test|lint)|tsc|oxlint|typecheck|lint|test:)/.test(cmd)
          )
            return "verification";
          return "mixed";
        },
      });
      const ok = result.code === 0 && complete && message;
      return {
        role,
        ...observed,
        message,
        status: ok ? "complete" : "incomplete",
        ...(!ok ? { reason: "missing-result" as const } : {}),
        fallback:
          arm === "guardian" &&
          observed.receipts.some(
            (r) => r.channel === "shell" && r.category === "verification",
          ),
      };
    },
  };
}
export const scriptedDriver: Driver = {
  turn: (task) => scriptedTurn(task, true),
};

export async function scriptedTurn(
  { fixture: f, scenario, role, arm, signal, observer }: Task,
  verify: boolean,
): ReturnType<Driver["turn"]> {
  const edit = (name: string, change: (s: string) => string) => {
    const path = join(f.root, name);
    writeFileSync(path, change(readFileSync(path, "utf8")));
  };
  const p0 = "packages/p0/leaf0.ts",
    p1 = "packages/p1/leaf0.ts";
  const update = (name: string, n: number) => {
    edit(name, (s) => s.replace(/= shared.*;/, "= shared + " + n + ";"));
    edit(name.replace(".ts", ".test.ts"), (s) =>
      s.replace(/toBe\(\d\)/, "toBe(" + (n + 1) + ")"),
    );
  };
  const run = (...args: string[]) => execute(args, f, signal, observer.env);
  if (role === "editor") {
    switch (scenario) {
      case "assertion":
        await run("bun", "test", "./packages/p0/leaf0.test.ts");
        edit(p0, (s) => s.replace(" + 1", ""));
        break;
      case "transitive":
        edit("shared.ts", (s) => s.replace("0", "1"));
        break;
      case "diagnostics":
        edit(p0, (s) => s.replace("string", "number"));
        edit(p1, (s) => s.replace("debugger;", ""));
        break;
      case "coverage":
        edit(
          "packages/p0/leaf0.test.ts",
          (s) =>
            s + 'test("negative",()=>expect(classify(-1)).toBe("negative"));\n',
        );
        break;
      default:
        update(p0, 1);
    }
  }
  if (role === "reviewer" && scenario === "concurrent") update(p1, 2);
  if (role === "verifier") {
    if (scenario === "handoff") update(p0, 2);
    if (verify)
      for (const args of [
        ["bun", "test"],
        ["node_modules/.bin/tsc", "--noEmit"],
        ["bun", ...benchLintArgs],
      ])
        if ((await run(...args)).code !== 0)
          throw Error("Scripted verification failed");
  }
  return {
    role,
    status: "complete",
    message: role === "signoff" ? "PASS" : role + " complete",
    usage: null,
    receipts: [],
    fallback: verify && arm === "guardian" && role === "verifier",
  };
}
