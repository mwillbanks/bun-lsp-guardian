import { homedir, hostname } from "node:os";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { createOpenCodeDriver } from "./opencode";
import { createCodexDriver } from "./actors";
import { astraShort } from "./cost";
import { estimateTokens } from "./delivery";
import { scenarios } from "./scenarios";
import { planPairs } from "./schedule";
import { runSession } from "./session";
import { summarizeAttempt, validatePilot, type Observation } from "./validate";

export interface PilotConfig {
  runId: string;
  seed: number;
  guardian: string;
  sessionMs: number;
  roleMs: number;
  maxRoles: number;
  quota: string;
  model: "gpt-6.3-astra";
  diagnostic: boolean;
  client?: "opencode";
  scenarios?: string[];
}
function directory(id: string) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(id))
    throw Error("Invalid pilot ID");
  return join(import.meta.dir, "../../../bin/benchmarks/field", id);
}
export function preflight(c: PilotConfig) {
  directory(c.runId);
  if (
    (c.client !== undefined && c.client !== "opencode") ||
    Object.keys(c)
      .filter((k) => k !== "client" && k !== "scenarios")
      .sort()
      .join() !==
      "diagnostic,guardian,maxRoles,model,quota,roleMs,runId,seed,sessionMs" ||
    (c.scenarios !== undefined &&
      (!Array.isArray(c.scenarios) ||
        c.diagnostic ||
        c.scenarios.length * 8 !== c.maxRoles ||
        new Set(c.scenarios).size !== c.scenarios.length ||
        c.scenarios.some(
          (key) => typeof key !== "string" || !Object.hasOwn(scenarios, key),
        ))) ||
    !Number.isSafeInteger(c.seed) ||
    c.model !== astraShort.model ||
    !isAbsolute(c.guardian) ||
    typeof c.diagnostic !== "boolean" ||
    typeof c.quota !== "string" ||
    !/^\d{1,2}% used(?: of Pro \d{1,6}min window)?$/.test(c.quota) ||
    ![c.roleMs, c.sessionMs, c.maxRoles].every(
      (x) => Number.isSafeInteger(x) && x > 0,
    ) ||
    c.roleMs > c.sessionMs ||
    c.sessionMs > 3600000 ||
    c.maxRoles % 8 ||
    c.maxRoles > (c.diagnostic ? 8 : 56)
  )
    throw Error("Invalid subscription pilot limits");
}
function digest(file: string) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
function command(args: string[]) {
  const result = Bun.spawnSync(args, { timeout: 5000 });
  if (!result.success)
    throw Error("Pilot prerequisite unavailable: " + args[0]);
  return (result.stdout.toString() + result.stderr.toString()).trim();
}
function clientVersion(config: PilotConfig) {
  if (config.client === "opencode") {
    const version = command(["opencode", "--version"]);
    if (version !== "opencode v2.5.1")
      throw Error("Recalibrate OpenCode version");
    const accounts = JSON.parse(
      command(["opencode", "--standalone", "auth", "list", "--format", "json"]),
    );
    const connections = accounts.find(
      (v: { id: string }) => v.id === "openai",
    )?.connections;
    if (
      !Array.isArray(connections) ||
      connections.length !== 1 ||
      connections[0].method !== "oauth"
    )
      throw Error("Expected OpenAI subscription via OpenCode");
    return version;
  }
  if (!config.diagnostic)
    throw Error(
      "Codex client delivery calibration unavailable; diagnostic canary only",
    );
  const home = process.env.CODEX_HOME;
  if (
    !home ||
    !isAbsolute(home) ||
    !existsSync(home) ||
    !lstatSync(home).isDirectory() ||
    realpathSync(home) === join(realpathSync(homedir()), ".codex") ||
    (existsSync(join(home, "skills")) &&
      (!lstatSync(join(home, "skills")).isDirectory() ||
        readdirSync(join(home, "skills")).some(
          (entry) => entry !== ".system",
        ))) ||
    ["AGENTS.md", "AGENTS.override.md", "config.toml"].some((name) =>
      existsSync(join(home, name)),
    )
  )
    throw Error(
      "Set CODEX_HOME to a separate signed-in benchmark directory without personal instructions or config",
    );
  if (
    !/^Logged in using ChatGPT\b/i.test(command(["codex", "login", "status"]))
  )
    throw Error("ChatGPT subscription required");
  const codex = command(["codex", "--version"]).match(/codex-cli [\d.]+/)?.[0];
  if (!codex) throw Error("Unknown Codex version");
  return codex;
}
export function manifestFor(config: PilotConfig) {
  const clientBuild = clientVersion(config);
  const host = createHash("sha256").update(hostname()).digest("hex");
  const revision = command(["git", "rev-parse", "HEAD"]);
  const { guardian, ...limits } = config;
  const pairs = planPairs("pilot", config.seed)
    .filter((p) => !config.scenarios || config.scenarios.includes(p.scenario))
    .sort(
      (a, b) => Number(b.scenario === "leaf") - Number(a.scenario === "leaf"),
    );
  const instrumentation = Object.fromEntries(
    [
      "actors",
      "opencode",
      "schedule",
      "scenarios",
      "../generate",
      "session",
      "observe",
      "delivery",
      "grade",
      "ledger",
      "pilot",
      "validate",
      "usage",
      "report",
      "cost",
      "tap",
      "timeline",
      "cohorts",
      "../../opencode-guardian/src/index",
      "../../opencode-guardian/src/catalog",
      "../../opencode-guardian/src/session",
      "../../opencode-guardian/src/broker",
      "../../guardian/src/verification/workstream",
      "../../opencode-guardian/src/delivery",
      "broker",
      "matrix",
    ].map((name) => [name, digest(join(import.meta.dir, name + ".ts"))]),
  );
  return {
    ...limits,
    reuse: process.env.GUARDIAN_REUSE_PILOT,
    host,
    clientBuild,
    revision,
    bun: Bun.version,
    phase: "pilot",
    version: 1,
    pairs: pairs.slice(0, config.maxRoles / 8),
    guardianDigest: digest(guardian),
    instrumentation,
    rate: astraShort,
    tokenizer: estimateTokens.id,
  };
}
type Manifest = ReturnType<typeof manifestFor>;
function save(path: string, value: string) {
  writeFileSync(path, value, { mode: 0o600, flag: "wx" });
}
function load(dir: string) {
  if (!lstatSync(dir).isDirectory() || lstatSync(dir).mode & 0o077)
    throw Error("Expected private pilot directory");
  return JSON.parse(readFileSync(join(dir, "pilot.json"), "utf8")) as Manifest;
}
export function pilotReport(runId: string) {
  const dir = directory(runId);
  const manifest = load(dir);
  const attempts: Observation[] = [];
  const interrupted: string[] = [];
  for (const pair of manifest.pairs)
    for (const arm of pair.order) {
      const id = pair.key + "-" + arm;
      const file = join(dir, id + ".json");
      if (existsSync(file))
        attempts.push(JSON.parse(readFileSync(file, "utf8")));
      else if (existsSync(file + ".started")) interrupted.push(id);
    }
  const decision = validatePilot(manifest, attempts);
  if (interrupted.length)
    decision.blockers.push("interrupted or failed session");
  const lines = [
    "# Private pilot: " + runId,
    manifest.diagnostic ? "Diagnostic only" : "Pilot only",
    (manifest.clientBuild ?? "Codex") +
      " subscription; quota at start: " +
      manifest.quota +
      ". No billed amount available. USD values are API-equivalent estimates only.",
    "Maximum role turns: " +
      manifest.maxRoles +
      ". One session per role; tool rounds are not capped separately.",
    "Model: " + manifest.model + ". Tokenizer: " + manifest.tokenizer + ".",
    "Interrupted or failed attempts with unknown usage: " +
      (interrupted.join(", ") || "none"),
    "## Decision",
    "~~~json",
    JSON.stringify(decision, null, 2),
    "~~~",
  ];
  for (const a of attempts)
    lines.push("## " + a.id, "~~~json", JSON.stringify(a, null, 2), "~~~");
  const tmp = join(dir, crypto.randomUUID() + ".tmp");
  save(tmp, lines.join("\n") + "\n");
  renameSync(tmp, join(dir, "pilot.md"));
  return decision;
}
export async function runPilot(config: PilotConfig) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGTERM", cancel);
  process.on("SIGINT", cancel);
  try {
    return await executePilot(config, controller.signal);
  } finally {
    process.off("SIGTERM", cancel);
    process.off("SIGINT", cancel);
  }
}
async function executePilot(config: PilotConfig, signal: AbortSignal) {
  preflight(config);
  const manifest = manifestFor(config);
  const dir = directory(config.runId);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (manifest.reuse) {
      const source = directory(manifest.reuse);
      const previous = load(source);
      // Reuse complete observations only across reporting-only changes.
      const comparable = (m: Manifest) =>
        JSON.stringify({
          ...m,
          runId: undefined,
          reuse: undefined,
          instrumentation: m.instrumentation,
        });
      if (comparable(previous) !== comparable(manifest))
        throw Error("Incompatible pilot measurements");
      const observations: Observation[] = [];
      for (const pair of manifest.pairs) {
        const files = pair.order.map((arm) => pair.key + "-" + arm + ".json");
        if (!files.every((file) => existsSync(join(source, file)))) break;
        const data = files.map((file) =>
          readFileSync(join(source, file), "utf8"),
        );
        observations.push(...data.map((row) => JSON.parse(row)));
        if (
          !validatePilot(
            {
              ...manifest,
              pairs: manifest.pairs.slice(0, observations.length / 2),
            },
            observations,
          ).canContinue
        )
          break;
        files.forEach((file, index) => save(join(dir, file), data[index]!));
      }
    }
    save(join(dir, "pilot.json"), JSON.stringify(manifest));
  }
  if (JSON.stringify(load(dir)) !== JSON.stringify(manifest))
    throw Error("Pilot configuration or instrumentation changed; use a new ID");
  const driver = (
    config.client === "opencode" ? createOpenCodeDriver : createCodexDriver
  )({ guardian: config.guardian });
  const attempts: Observation[] = [];
  for (const pair of manifest.pairs) {
    if ((attempts.length + 2) * 4 > config.maxRoles) break;
    for (const arm of pair.order) {
      const id = pair.key + "-" + arm;
      const file = join(dir, id + ".json");
      if (!existsSync(file)) {
        if (signal.aborted || existsSync(file + ".started"))
          return pilotReport(config.runId);
        save(file + ".started", id);
        try {
          const result = await runSession(
            {
              id,
              pair,
              arm,
              signal,
              roleMs: config.roleMs,
              sessionMs: config.sessionMs,
            },
            driver,
          );
          const tmp = file + ".tmp";
          save(tmp, JSON.stringify(summarizeAttempt(result)));
          renameSync(tmp, file);
        } catch {
          return pilotReport(config.runId);
        }
      }
      attempts.push(JSON.parse(readFileSync(file, "utf8")));
      if (attempts.at(-1)?.roles.some((r) => r.reason === "isolation"))
        return pilotReport(config.runId);
    }
    if (
      attempts.length === 2 &&
      process.env.GUARDIAN_CONTINUE_PILOT !== config.runId
    )
      break;
    const completed = manifest.pairs.slice(0, attempts.length / 2);
    if (!validatePilot({ ...manifest, pairs: completed }, attempts).canContinue)
      break;
  }
  return pilotReport(config.runId);
}
