import { join } from "node:path";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { planPairs } from "./schedule";
import { runSession } from "./session";
import { manifestFor } from "./pilot";
import { summarizeAttempt } from "./validate";
import { summarizeTeam } from "./cohorts";
import { withFinalization } from "./broker";
import { createOpenCodeDriver } from "./opencode";
import { attributable } from "./matrix";
import { requireStudyRow } from "./study-report";
import {
  adapterDigest,
  fullStudyRoot,
  requireStudyIdentity,
} from "./study-identity";

export async function study(runId: string, quota: string) {
  if (
    !/^full-[a-z0-9-]+$/.test(runId) ||
    !/^\d{1,2}% used of Pro 10080min window$/.test(quota)
  )
    throw Error("Expected a private run ID and subscription quota");
  const root = fullStudyRoot();
  const guardian = join(root, "mcp-lsp-bridge");
  const plugin = join(root, "plugin");
  const dir = join(root, runId);
  const config = {
    runId,
    guardian,
    client: "opencode" as const,
    quota,
    model: "gpt-6.3-astra" as const,
    diagnostic: false,
    sessionMs: 480000,
    roleMs: 115000,
    maxRoles: 560,
    seed: 42,
  };
  const pairs = planPairs("full", 42);
  const hash = (path: string) => Bun.SHA256.hash(readFileSync(path), "hex");
  const adapter = adapterDigest(
    join(plugin, "index.js"),
    "restore the staged full-study plugin",
  );
  const manifest = {
    ...manifestFor(config),
    phase: "full",
    version: 4,
    pairs,
    plugin: adapter,
    runner: hash(import.meta.path),
  };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const save = (name: string, data: unknown) =>
    writeFileSync(join(dir, name), JSON.stringify(data), {
      flag: "wx",
      mode: 0o600,
    });

  const manifestPath = join(dir, "manifest.json");
  if (existsSync(manifestPath)) requireStudyIdentity(manifestPath, [manifest]);
  else {
    if (readdirSync(dir).length)
      throw Error("Missing manifest in populated study; use a new run ID");
    save("manifest.json", manifest);
  }
  // Validate all retained evidence before filling any gaps in the schedule.
  const pending = pairs.flatMap((pair) =>
    pair.order.flatMap((arm) => {
      const label = arm === "cli" ? ("A" as const) : ("D" as const);
      const id = pair.key + "-" + label;
      const path = join(dir, id + ".json");
      if (!existsSync(path)) return [{ pair, arm, label, id }];
      requireStudyRow(JSON.parse(readFileSync(path, "utf8")), pair, label);
      return [];
    }),
  );
  for (const { pair, arm, label, id } of pending) {
    save(id + ".started", { id });
    const driver = createOpenCodeDriver({
      guardian,
      plugin,
      mode: label === "A" ? "observe" : "managed",
    });
    const a = await runSession(
      { ...config, pair, id, arm },
      label === "A" ? driver : withFinalization(driver, guardian),
    );
    const row = { label, ...summarizeAttempt(a), metrics: summarizeTeam(a) };
    save(id + ".json", row);
    console.log(
      JSON.stringify([
        id,
        row.grade,
        Math.round(a.agentMs),
        a.roles.map((r) => r.reason ?? "ok"),
        attributable(row),
      ]),
    );
    requireStudyRow(row, pair, label);
  }
}
if (import.meta.main) await study(process.argv[2] ?? "", process.argv[3] ?? "");
