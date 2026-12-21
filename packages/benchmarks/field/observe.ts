import { createEffectiveInventory } from "../../guardian/src/workspace/graph";
import { join, delimiter } from "node:path";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Fixture } from "./contract";
import type { Role } from "../team-score";
import { groupExecutions, type Execution } from "./ledger";

// Use the same snapshot implementation in the observer and child processes.
// Do not import the generated child module: it is removed before LCOV collection.
function snapshotTree(
  root: string,
  fs: typeof import("node:fs"),
  path: typeof import("node:path"),
) {
  const digest = (value: string) =>
    new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");

  const hash = new Bun.CryptoHasher("sha256");
  function walk(dir: string) {
    for (const entry of fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      if (
        ["node_modules", ".git", "coverage", ".bun-test-lsp"].includes(
          entry.name,
        )
      )
        continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile())
        hash.update(
          JSON.stringify([
            path.relative(root, file),
            digest(fs.readFileSync(file, "utf8")),
          ]),
        );
    }
  }
  try {
    walk(root);
    return hash.digest("hex");
  } catch {
    return "";
  }
}

// Run in the fixture process, not the agent. Keep partial starts if killed.
// Only hashes of flags and files leave the process.
const runtime = `
const fs=require("node:fs"), path=require("node:path");
const root=path.resolve(__dirname,"../project");
const digest=value=>new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex");
const record=row=>fs.appendFileSync(path.join(__dirname,"events"),JSON.stringify(row)+"\\n");
const snapshot=()=>(${snapshotTree.toString()})(root,fs,path);
const processId=crypto.randomUUID();
const now=()=>performance.timeOrigin+performance.now();
let start,revision;
function begin(provider,unit,args){
 if(!revision){
  revision=snapshot();
  start=now();
  process.once("exit",code=>record({processId,end:now(),endRevision:snapshot(),outcome:code?"fail":"pass"}));
 }
 record({processId,provider,unit,inputs:digest(path.relative(root,process.cwd())),flags:digest(args),revision,start});
}
module.exports={snapshot,begin,processId};
`;

type Finish = Pick<Execution, "end" | "endRevision" | "outcome">;

export type RequestMeasurement = {
  started: number;
  finished: number;
  scopeHash: string;
};
export function setupObserver(fixture: Fixture, session: string) {
  const { root, cache } = fixture,
    bin = join(root, "node_modules/.bin");
  const inventory = createEffectiveInventory(root);
  const log = join(cache, "events"),
    helper = join(cache, "meter.cjs");
  writeFileSync(log, "");
  writeFileSync(helper, runtime);
  const snapshot = () =>
    snapshotTree(root, require("node:fs"), require("node:path"));
  const loads = join(root, "node_modules", ".field-loads");
  writeFileSync(loads, "");
  const bun = Bun.which("bun")!;
  writeFileSync(
    join(cache, "bun"),
    `#!${bun}
 const args=Bun.argv.slice(2);
 if(args[0]==="lint"&&!args.some(x=>["--help","-h","--rules","--doctor","--version"].includes(x)))
 require("./meter.cjs").begin("lint","workspace",args);
 if(args[0]==="test"){
 const meter=require("./meter.cjs");
 meter.begin("tests","workspace",args.filter((x,i)=>x.startsWith("-")||["-t","--test-name-pattern","--seed","--timeout","--rerun-each"].includes(args[i-1])));
 process.env.FIELD_RUN=meter.processId;
 }
 Bun.spawn([process.execPath,...args],{env:{...process.env},stdin:"inherit",stdout:"inherit",stderr:"inherit"}).exited.then(code=>process.exit(code));
 `,
    { mode: 0o755 },
  );
  const path = join(bin, "tsc");
  renameSync(path, path + ".native");
  writeFileSync(
    path,
    `#!${bun}
const args=Bun.argv.slice(2);
if(!args.some(arg=>["--version","-v","--help","-h","--showConfig","--listFilesOnly"].includes(arg)))
 require("../../../cache/meter.cjs").begin("types","workspace",args);
const child=Bun.spawn([__filename+".native",...args],{stdin:"inherit",stdout:"inherit",stderr:"inherit"});
child.exited.then(code=>process.exit(code));
`,
    { mode: 0o755 },
  );
  const guardianLoads = new Map<string, Execution>();
  const extra: Execution[] = [],
    seen = new Set<string>();
  function status(
    role: Role,
    requestId: string,
    scope: string,
    result: Record<string, unknown>,
    startRevision: string,
    freshnessReason = false,
    measurement?: RequestMeasurement,
  ) {
    const end =
      measurement?.finished ??
      (typeof result.finished === "number"
        ? result.finished
        : performance.timeOrigin + performance.now());
    const endRevision = snapshot();
    const {
      ownerId,
      revision,
      generation,
      verifiedGeneration,
      providersReused,
      pending,
    } = result;
    const effectiveScope =
      result.scope === "workspace" ||
      result.scope === "affected" ||
      result.scope === "targeted"
        ? result.scope
        : scope;
    const base: Execution = {
      session,
      role,
      requestId,
      revision: startRevision,
      endRevision,
      start:
        measurement?.started ??
        (typeof result.started === "number" ? result.started : end),
      end,
      provider: "status",
      unit:
        measurement?.scopeHash ??
        (typeof result.scopeHash === "string" ? result.scopeHash : scope),
      inputs: JSON.stringify([ownerId, revision, generation, result.status]),
      flags: "",
      pending:
        effectiveScope === "workspace"
          ? Boolean(pending)
          : Boolean(result.scopePending),
      freshnessReason,
      outcome:
        result.status === "PASS"
          ? "pass"
          : result.status === "FAIL"
            ? "fail"
            : "unknown",
    };
    extra.push(base);
    const verified =
      typeof ownerId === "string" &&
      typeof revision === "string" &&
      !!revision &&
      Number.isSafeInteger(generation) &&
      generation === verifiedGeneration &&
      startRevision === endRevision &&
      !!startRevision &&
      (result.fingerprint === undefined || result.fingerprint === revision) &&
      revision === inventory.scan().fingerprint;
    const tests =
      (
        result.providers as
          { tests?: { state: string; durationMs: number } } | undefined
      )?.tests ??
      ((result.coverage || "uncoveredLines" in result) &&
      typeof result.lastRunMs === "number"
        ? { state: result.status, durationMs: result.lastRunMs }
        : undefined);
    if (tests && Number(result.executed) > 0) {
      // OpenCode may return several MCP calls in a single tool event.
      const rows = readLoads(
        typeof result.loadBytes === "number" ? result.loadBytes : undefined,
      ).filter(([pid]) => /^\d+$/.test(pid) && !guardianLoads.has(pid));
      const expected = new Set(
        Array.isArray(result.executedFiles) ? result.executedFiles : [],
      );
      const matched =
        verified &&
        Number.isFinite(tests.durationMs) &&
        rows.length === Number(result.executed) &&
        new Set(rows.map(([pid]) => pid)).size === 1 &&
        (!expected.size || rows.every(([, file]) => expected.has(file)));
      for (const [pid, unit] of rows) {
        if (!matched) {
          guardianLoads.set(pid, {
            ...base,
            revision: "",
            provider: "tests",
            processId: pid,
            unit,
            outcome: "unknown",
          });
          continue;
        }
        guardianLoads.set(pid, {
          ...base,
          provider: "tests",
          processId: pid,
          start: end - tests.durationMs,
          inputs: new Bun.CryptoHasher("sha256")
            .update(JSON.stringify(""))
            .digest("hex"),
          // Pending counts other workspace suites, not this completed process.
          pending: false,
          flags:
            result.coverage || "uncoveredLines" in result
              ? "coverage"
              : new Bun.CryptoHasher("sha256").update("[]").digest("hex"),
          outcome:
            tests.state === "PASS"
              ? "pass"
              : tests.state === "FAIL"
                ? "fail"
                : "unknown",
        });
      }
    }
    if (typeof ownerId !== "string") return;
    extra.push({ ...base, provider: "owner", unit: ownerId });
    // Persistent TS7 workers can serve multiple generations. Only completed
    // provider evidence identifies a check; process startup does not.
    const types = (
      result.providers as
        { types?: { state: string; durationMs: number } } | undefined
    )?.types;
    const key = JSON.stringify([ownerId, revision, generation, result.runId]);
    if (
      !types ||
      !Number.isFinite(types.durationMs) ||
      types.durationMs <= 0 ||
      providersReused !== false ||
      generation !== verifiedGeneration ||
      !Number.isSafeInteger(generation) ||
      seen.has(key) ||
      !["PASS", "FAIL"].includes(types.state)
    )
      return;
    seen.add(key);
    extra.push({
      ...base,
      revision: verified ? startRevision : "",
      provider: "types",
      unit: "workspace",
      inputs: "guardian",
      start: end - (types.durationMs ?? 0),
      outcome: types.state === "PASS" ? "pass" : "fail",
    });
  }
  function readLoads(limit?: number): [string, string][] {
    return readFileSync(loads)
      .subarray(0, limit)
      .toString("utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [pid, unit] = JSON.parse(line);
        return [String(pid), unit];
      });
  }
  function collect() {
    const starts: Execution[] = [],
      ends = new Map<string, Finish>();
    for (const line of readFileSync(log, "utf8").split("\n")) {
      if (!line) continue;
      const row = JSON.parse(line);
      if (row.provider) starts.push(row);
      else ends.set(row.processId, row);
    }
    const events = [...extra],
      native = new Map<string, Execution>();
    for (const row of starts) {
      const id = row.processId!;
      const event: Execution = {
        ...row,
        session,
        ...(ends.get(id) ?? {
          end: row.start,
          endRevision: "",
          outcome: "aborted",
        }),
      };
      if (row.provider === "tests") native.set(id, event);
      else events.push(event);
    }
    for (const run of [...native.values(), ...guardianLoads.values()]) {
      if (run.provider === "tests")
        events.push({ ...run, testProcess: true, unit: "workspace" });
    }
    for (const [i, [id, unit]] of readLoads().entries()) {
      const run = native.get(id) ?? guardianLoads.get(id);
      events.push({
        ...run,
        session,
        unit,
        provider: "tests",
        processId: id,
        suiteId: id + ":" + i,
        revision: run?.revision ?? "",
        endRevision: run?.endRevision ?? "",
        inputs: run?.inputs ?? "",
        flags: run?.flags ?? "",
        start: run?.start ?? 0,
        end: run?.end ?? 0,
        outcome: run && run.outcome !== "unknown" ? "loaded" : "unknown",
      });
    }
    return groupExecutions(events);
  }
  return {
    snapshot,
    collect,
    status,
    env: { PATH: cache + delimiter + bin + delimiter + process.env.PATH },
  };
}
