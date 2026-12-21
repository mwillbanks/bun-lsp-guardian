import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  createCodexDriver,
  execute,
  IsolationError,
  type Driver,
} from "./actors";
import {
  recordStep,
  reconcileDispatch,
  type StepCost,
  type ToolEvidence,
} from "./timeline";
import {
  estimateTokens,
  summarizeDeliveries,
  recordDelivery,
  type Delivery,
  type Receipt,
} from "./delivery";
import { evidenceScope } from "./cohorts";
import { isRecord, readUsage } from "./usage";

type Task = Parameters<Driver["turn"]>[0];
type Context = Pick<Task, "arm" | "role"> & {
  progress?: Task["progress"];
  clock?: () => number;
  fixtureDigest?: string;
  observer: Pick<Task["observer"], "status" | "snapshot">;
};

function stepUsage(tokens: unknown) {
  if (!isRecord(tokens) || !isRecord(tokens.cache)) return null;
  const {
    input,
    output,
    reasoning,
    cache: { read, write },
  } = tokens;
  if (
    typeof input !== "number" ||
    typeof output !== "number" ||
    typeof reasoning !== "number" ||
    typeof read !== "number" ||
    typeof write !== "number" ||
    !Number.isSafeInteger(input) ||
    input < 0 ||
    output < 0
  )
    return null;
  return readUsage({
    input_tokens: input + read + write,
    cached_input_tokens: read,
    cache_write_input_tokens: write,
    output_tokens: output + reasoning,
    reasoning_output_tokens: reasoning,
  });
}

export function shellCategory(command: unknown): Delivery["category"] {
  if (typeof command !== "string") return "mixed";
  if (
    /^\s*bun\s+(?:-e|--eval)\b/.test(command) &&
    /\b(?:assert|throw|expect|exit)\b/.test(command)
  )
    return "verification";
  const segments = command
    .replaceAll("2>&1", "")
    .split(/\s*(?:&&|\|\||;|\n)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
  const kinds = new Set(
    segments.map((part) => {
      if (/^(?:cd|export|set)\s/.test(part)) return "silent";

      if (/^(?:guardian skills|bun (?:run )?intent (?:list|load))\b/.test(part))
        return "skill";
      if (
        /^(?:\w+=\S+\s+)*(?:(?:bunx?(?:\s+--no-install)?\s+(?:run\s+)?)?(?:\.?\/?node_modules\/\.bin\/)?(?:tsc|tsgo|tsrs|oxlint|typecheck|check:types|lint)\b|bun\s+(?:run\s+)?(?:test|lint)\b)/.test(
          part,
        ) ||
        /^(?:cat|head|tail|rg|grep|sed)\s.*(?:\/shell\/.*\.out|\.(?:log|lcov)\b)/.test(
          part,
        )
      )
        return "verification";
      if (
        /^(?:cat|echo|printf|ls|pwd|head|tail|sed|rg|grep|git|find|wc|diff|mkdir|cp|mv|touch|rm)\b/.test(
          part,
        )
      )
        return "other";
      return "mixed";
    }),
  );
  kinds.delete("silent");
  const first = kinds.values().next().value;
  return kinds.size > 1
    ? "mixed"
    : first === "silent" || !first
      ? "other"
      : first;
}

export function openCodeStream({
  role,
  arm,
  observer,
  clock,
  fixtureDigest,
  progress,
}: Context) {
  const timeline: StepCost[] = [],
    tools: ToolEvidence[] = [];
  const edits: {
    step: number;
    tool: string;
    revision: string;
    effective: boolean;
  }[] = [];
  let lastEdit = "";
  let started = 0;
  const receipts: Receipt[] = [];
  const pending: Delivery[] = [];
  const seen = new Set<string>();
  const total = {
    input: 0,
    output: 0,
    reasoning: 0,
    cachedInput: 0,
    cacheWriteInput: 0,
  };
  let valid = true,
    starts = 0,
    finishes = 0,
    message = "",
    revision = "",
    complete = false,
    failed = false;
  function flush(delivered: boolean) {
    for (const event of pending.splice(0))
      receipts.push(
        recordDelivery({ ...event, text: delivered ? event.text : null }),
      );
  }
  function accept(event: unknown) {
    if (!isRecord(event)) throw Error("Invalid OpenCode event");
    if (event.type === "error") failed = true;
    progress?.(
      event.type === "tool_use"
        ? "tool"
        : event.type === "step_start"
          ? "step"
          : "stream",
    );
    const part = event.part;
    if (!isRecord(part)) return;
    const id = part.partID ?? part.id;
    if (typeof id === "string") {
      const key = String(event.type) + ":" + id;
      if (seen.has(key)) return;
      seen.add(key);
    }
    if (event.type === "step_start") {
      flush(true);
      starts++;
      started = clock?.() ?? 0;
      revision = observer.snapshot();
      message = "";
      complete = false;
    }
    if (event.type === "text" && typeof part.text === "string")
      message += part.text;
    if (event.type === "step_finish") {
      finishes++;
      complete = part.reason === "stop";
      const usage = stepUsage(part.tokens);
      if (clock && fixtureDigest)
        timeline.push(
          recordStep({
            arm,
            role,
            revision,
            fixtureDigest,
            step: finishes,
            startMs: started,
            endMs: clock(),
            usage,
          }),
        );
      if (!usage) valid = false;
      else {
        total.input += usage.input;
        total.cachedInput += usage.cachedInput;
        total.cacheWriteInput += usage.cacheWriteInput!;
        total.output += usage.output;
        total.reasoning += usage.reasoning!;
        progress?.("finish", { ...total });
      }
    }
    if (event.type !== "tool_use") return;
    const { tool, state } = part;
    if (
      typeof tool !== "string" ||
      !isRecord(state) ||
      typeof id !== "string" ||
      !id
    )
      throw Error("Invalid OpenCode tool event");
    if (
      clock &&
      (["edit", "write", "apply_patch", "patch"].includes(tool) ||
        tool === "shell" ||
        tool === "bash")
    ) {
      const after = observer.snapshot();
      if (after !== revision || !["shell", "bash"].includes(tool)) {
        edits.push({
          step: starts,
          tool,
          revision: after,
          effective: after !== (lastEdit || revision),
        });
        lastEdit = after;
      }
    }
    const native = [
      "read",
      "glob",
      "grep",
      "edit",
      "write",
      "apply_patch",
      "patch",
      "todowrite",
      "skill",
      "list",
      "question",
    ].includes(tool);
    const shell = tool === "shell" || tool === "bash";
    const input = isRecord(state.input) ? state.input : {};
    const metadata = isRecord(state.metadata) ? state.metadata : {};
    const detail = isRecord(metadata.metadata) ? metadata.metadata : metadata;
    const calls = Array.isArray(detail.toolCalls) ? detail.toolCalls : [];
    let kind: Delivery["category"] = shell
      ? shellCategory(input.command)
      : native
        ? "other"
        : "mixed";
    if (
      tool === "read" &&
      /(?:\/shell\/.*\.out|\.(?:log|lcov)\b)/.test(
        String(input.filePath ?? input.path),
      )
    )
      kind = "verification";
    if (tool === "skill") kind = "skill";
    if (!native && !shell && tool !== "execute")
      throw new IsolationError("Unexpected OpenCode tool");
    let statusInput: Record<string, unknown> | undefined;
    let checks = 0;
    for (const call of calls) {
      if (!isRecord(call) || typeof call.tool !== "string") continue;
      if (call.tool === "search") continue;
      if (!call.tool.includes(".")) continue;
      if (
        arm !== "guardian" ||
        !/^guardian\.(get_status|get_details|get_coverage|force_run)$/.test(
          call.tool,
        )
      )
        throw new IsolationError("Unexpected MCP");
      checks++;
      if (
        call.tool === "guardian.get_status" &&
        call.status === "completed" &&
        isRecord(call.input)
      )
        statusInput = call.input;
    }
    if (checks) kind = checks === calls.length ? "verification" : "mixed";
    else if (calls.length && calls.every((c) => c?.tool === "search"))
      kind = "other";
    const content = metadata.content;
    // OpenCode sends nonzero exit codes as an additional text block.
    // Preserve the client boundary instead of falling back to raw stdout.
    const blocks =
      Array.isArray(content) &&
      content.length &&
      content.every((c) => c?.type === "text" && typeof c.text === "string")
        ? content.map((c) => String(c.text))
        : null;
    const output = blocks
      ? blocks.join("\n")
      : Array.isArray(content)
        ? null
        : state.status === "completed" && typeof state.output === "string"
          ? state.output
          : null;
    if (statusInput && checks === 1 && output) {
      let result: unknown;
      try {
        result = JSON.parse(output);
      } catch {
        /* Truncated status is not evidence. */
      }
      if (isRecord(result))
        observer.status(
          role,
          id,
          evidenceScope("get_status", statusInput.scope, statusInput.files),
          result,
          revision,
        );
    }
    const delivery: Delivery = {
      recipient: role,
      turn: role,
      sourceEventId: id,
      deliveryId: id,
      channel: shell || native ? "shell" : "mcp",
      category: kind,
      text: output,
      truncated: detail.truncated === true,
    };
    pending.push(delivery);
    const time = isRecord(state.time) ? state.time : undefined;
    const durationMs =
      time &&
      typeof time.start === "number" &&
      typeof time.end === "number" &&
      time.end >= time.start
        ? time.end - time.start
        : null;
    if (clock)
      tools.push({
        durationMs,
        classification:
          kind === "other" && calls.length
            ? "discovery"
            : kind === "verification" &&
                (tool === "read" ||
                  (shell &&
                    /^(?:cat|head|tail|rg|grep|sed)\s/.test(
                      String(input.command),
                    )))
              ? "readback"
              : kind,
        receipt: recordDelivery(delivery),
        sourceStep: starts,
        bytes: Buffer.byteLength(output ?? ""),
        aliases: [part.id, part.partID, part.callID].filter(
          (v): v is string => typeof v === "string",
        ),
        argumentsTokens: estimateTokens(JSON.stringify(input)),
      });
  }
  function finish(code: number, trace?: unknown[]) {
    flush(false);
    const balanced = starts > 0 && starts === finishes;
    const ok =
      code === 0 && balanced && complete && !failed && !!message.trim();
    const dispatch = trace
      ? reconcileDispatch(trace, timeline, tools)
      : undefined;
    if (dispatch?.dispatchUnknown)
      console.error(
        "Unresolved dispatch",
        role,
        JSON.stringify({
          rows: trace?.map((r) =>
            isRecord(r) && Array.isArray(r.items)
              ? [
                  r.step,
                  r.items.length,
                  r.items
                    .filter((x) => x.unsupported)
                    .map((x) => x.unsupported),
                ]
              : null,
          ),
          tools: tools.map((t) => [t.sourceStep, t.classification]),
          steps: timeline.map((s) => s.deliveries.length),
        }),
      );
    return {
      role,
      message,
      receipts: dispatch?.receipts ?? receipts,
      edits,
      ...(dispatch
        ? {
            timeline,
            dispatchUnknown: dispatch.dispatchUnknown || !valid || !balanced,
            jsonlTokens: summarizeDeliveries(receipts).tokens,
          }
        : {}),
      usage: valid && balanced ? total : null,
      status: ok ? ("complete" as const) : ("incomplete" as const),
      ...(!ok ? { reason: "missing-result" as const } : {}),
      fallback:
        arm === "guardian" &&
        receipts.some(
          (r) => r.channel === "shell" && r.category === "verification",
        ),
    };
  }
  return { accept, finish };
}

export function createOpenCodeDriver({
  guardian,
  plugin,
  mode = "observe",
  qualificationPort,
  executable,
}: {
  executable?: string;
  qualificationPort?: number;
  guardian: string;
  plugin?: string;
  mode?: "push" | "pull" | "observe" | "project" | "managed";
}): Driver {
  return {
    setup: createCodexDriver({ guardian }).setup,
    async turn(task) {
      const { fixture: f, arm, signal, prompt } = task;
      // The model can project only selected fields from the MCP result.
      // Observe the full provider verdict independently, never as token input.
      const log = join(f.cache, task.role + ".status");
      writeFileSync(log, "");
      let consumed = 0;
      function drain() {
        const lines = readFileSync(log, "utf8").split("\n");
        while (consumed < lines.length - 1) {
          const row = JSON.parse(lines[consumed++]!);
          task.observer.status(
            task.role,
            row.id,
            row.scope,
            row.result,
            row.revision,
          );
        }
      }
      const trace = join(f.cache, task.role + ".dispatch");
      if (plugin) writeFileSync(trace, "");
      const origin = task.startMs ?? performance.now();
      const stream = openCodeStream({
        clock: () => performance.now() - origin,
        fixtureDigest: f.digest,
        ...task,
        observer: { snapshot: task.observer.snapshot, status: () => {} },
      });
      const path = [
        f.cache,
        join(f.root, "node_modules/.bin"),
        "/opt/homebrew/bin",
        "/usr/bin",
        "/bin",
        ...(arm === "guardian" ? [dirname(guardian)] : []),
      ].join(":");
      const isolated = qualificationPort !== undefined;
      const config = {
        ...(isolated
          ? {
              enabled_providers: ["fixture"],
              provider: {
                fixture: {
                  npm: "@ai-sdk/openai-compatible",
                  name: "Fixture",
                  options: {
                    baseURL: "http://127.0.0.1:" + qualificationPort + "/v1",
                    apiKey: "fixture",
                  },
                  models: {
                    probe: {
                      name: "Probe",
                      limit: { context: 64000, output: 4096 },
                    },
                  },
                },
              },
            }
          : {}),
        ...(plugin
          ? {
              plugins: [
                {
                  package: plugin,
                  options: {
                    trace,
                    mode,
                    role: task.role,
                    mailbox: join(f.cache, "receipts"),
                  },
                },
              ],
            }
          : {}),
        share: "disabled",
        autoupdate: false,
        permission: {
          external_directory: "deny",
          task: "deny",
          webfetch: "deny",
        },
        mcp:
          arm === "guardian"
            ? {
                guardian: {
                  type: "local",
                  command: [
                    process.execPath,
                    join(import.meta.dir, "tap.ts"),
                    guardian,
                    log,
                    f.home,
                    path,
                    process.env.TMPDIR ?? "",
                  ],
                  environment: { GUARDIAN_SHARED: "1" },
                },
              }
            : {},
      };
      const env = {
        PATH: path,
        XDG_CONFIG_HOME: join(f.home, ".config"),
        XDG_STATE_HOME: join(f.home, ".local/state"),
        XDG_DATA_HOME: join(isolated ? f.home : homedir(), ".local/share"),
        ...(isolated ? { OPENCODE_DISABLE_MODELS_FETCH: "1" } : {}),
        OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      };
      const cli = executable ?? Bun.which("opencode") ?? "opencode";
      let session: string | undefined;
      async function cleanup() {
        if (!session) return;
        const id = session;
        session = undefined;
        if (
          (
            await execute(
              [cli, "--standalone", "session", "delete", id],
              f,
              AbortSignal.timeout(15000),
              env,
            )
          ).code !== 0
        )
          throw new IsolationError("OpenCode cleanup failed");
      }
      try {
        const { code } = await execute(
          [
            cli,
            "--standalone",
            "run",
            "--archived",
            "--format",
            "json",
            "-m",
            isolated ? "fixture/probe" : "openai/gpt-6.3-astra#low",
            ...(isolated ? ["--title", "Qualification"] : []),
          ],
          f,
          signal,
          env,
          prompt,
          (line) => {
            const event = JSON.parse(line);
            if (typeof event.sessionID === "string") session = event.sessionID;
            if (event.type === "tool_use" && arm === "guardian") drain();
            stream.accept(event);
          },
        );
        drain();
        const rows: unknown[] = [];
        if (plugin)
          for (const line of readFileSync(trace, "utf8")
            .split("\n")
            .filter(Boolean)) {
            try {
              rows.push(JSON.parse(line));
            } catch {
              rows.push(null);
            }
          }
        const result = stream.finish(
          code,
          isolated && !plugin ? undefined : rows,
        );
        const started = performance.now();
        task.progress?.("cleanup");
        await cleanup();
        signal.throwIfAborted();
        return {
          ...result,
          cleanupMs: performance.now() - started,
          instructions: estimateTokens(prompt),
        };
      } finally {
        await cleanup();
      }
    },
  };
}
