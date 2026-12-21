import { createHash, randomUUID } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { sizes } from "../generate";
import { scenarios, sources } from "./scenarios";
import type { Arm, Fixture, Pair, Phase, Scenario } from "./contract";

const repository = resolve(import.meta.dir, "../../..");
function hash(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}
function treeDigest(root: string) {
  const files = readdirSync(root, { recursive: true, encoding: "utf8" })
    .sort()
    .filter((path) => statSync(join(root, path)).isFile());
  return hash(
    JSON.stringify(
      files.map((path) => [path, hash(readFileSync(join(root, path)))]),
    ),
  );
}
function dependencies() {
  let lookup = createRequire(import.meta.url);
  const types = ["@types/bun", "bun-types", "@types/node", "undici-types"].map(
    (name) => {
      const path = lookup.resolve(name + "/package.json");
      lookup = createRequire(path);
      return {
        name,
        path: dirname(path),
        version: lookup(path).version as string,
      };
    },
  );
  const tools = ["typescript"].flatMap((name) => {
    const manifest = require.resolve(name + "/package.json");
    const pkg = require(manifest);
    const local = createRequire(manifest);
    const native = Object.keys(pkg.optionalDependencies)
      .filter((key) => key.includes(process.platform + "-" + process.arch))
      .flatMap((key) => {
        let resolved: string;
        try {
          resolved = local.resolve(key + "/package.json");
        } catch {
          return [];
        }
        if (local(resolved).version !== pkg.version)
          throw Error("Mismatched native build: " + key);
        return [
          {
            name: key,
            path: dirname(resolved),
            version: pkg.version as string,
          },
        ];
      });
    if (!native.length) throw Error("Missing native build: " + name);
    return [
      { name, path: dirname(manifest), version: pkg.version as string },
      ...native,
    ];
  });
  const pins = require(join(repository, "package.json")).devDependencies;
  for (const dep of [...types, ...tools])
    if (Object.hasOwn(pins, dep.name) && pins[dep.name] !== dep.version)
      throw Error("Mismatched build: " + dep.name);
  return [...types, ...tools];
}
export function checkTools(directory: string) {
  return ["tsc", "bun"].map((name) => {
    const path =
      name === "bun" ? Bun.which(name) : Bun.which(name, { PATH: directory });
    if (!path) throw Error("Missing tool: " + name);
    if (name === "bun") {
      const s = statSync(path, { bigint: true });
      return [name, hash([path, s.dev, s.ino, s.ctimeNs, s.size].join(":"))];
    }
    return [name, hash(readFileSync(path))];
  });
}
// Each process pins its starting lockfile. Recheck installed tools and dependency contents per fixture.
const initialLock = hash(readFileSync(join(repository, "bun.lock")));
function environment() {
  return {
    bun: Bun.revision,
    binaries: checkTools(join(repository, "node_modules/.bin")),
    lock: initialLock,
    dependencies: dependencies().map(({ name, path, version }) => [
      name,
      version,
      treeDigest(path),
    ]),
    tools: ["typescript"].map((name) => [
      name,
      hash(readFileSync(require.resolve(name + "/package.json"))),
    ]),
  };
}
function digest(
  files: Map<string, string>,
  env: ReturnType<typeof environment>,
) {
  return hash(JSON.stringify([env, [...files]]));
}
export function planPairs(phase: Phase, seed: number): Pair[] {
  if (!Number.isSafeInteger(seed)) throw Error("Invalid seed");
  const env = environment();
  const ids = Object.keys(scenarios) as Scenario[];
  const rank = (a: string, b: string) =>
    hash(seed + ":" + a).localeCompare(hash(seed + ":" + b));
  const pairs: Pair[] = [];
  for (const [index, scenario] of ids.sort(rank).entries()) {
    const fingerprint = digest(sources(scenario), env);
    const repetitions = Array.from(
      { length: phase === "pilot" ? 1 : 10 },
      (_, i) => i + 1,
    );
    const shuffled = [...repetitions].sort((a, b) =>
      rank(scenario + a, scenario + b),
    );
    for (const repetition of repetitions) {
      const cliFirst =
        phase === "pilot" ? index < 4 : shuffled.indexOf(repetition) < 5;
      pairs.push(
        Object.freeze({
          key: [phase, scenario, seed, repetition].join("-"),
          scenario,
          seed,
          repetition,
          digest: fingerprint,
          order: Object.freeze<[Arm, Arm]>(
            cliFirst ? ["cli", "guardian"] : ["guardian", "cli"],
          ),
        }),
      );
    }
  }
  return pairs.sort((a, b) => rank(a.key, b.key));
}
export function prepareSession(pair: Pair, arm: Arm): Fixture {
  const files = sources(pair.scenario);
  const fingerprint = digest(files, environment());
  if (fingerprint !== pair.digest) throw Error("Fixture or build mismatch");
  const base = mkdtempSync(join(tmpdir(), "field-" + arm + "-"));
  const cleanup = () => rmSync(base, { recursive: true, force: true });
  try {
    const root = join(base, "project"),
      home = join(base, "home"),
      cache = join(base, "cache");
    mkdirSync(home);
    mkdirSync(cache);
    for (const [name, data] of files) {
      const path = join(root, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, data);
    }
    for (const { name, path } of dependencies())
      cpSync(path, join(root, "node_modules", name), {
        recursive: true,
        dereference: true,
      });
    const bin = join(root, "node_modules/.bin");
    mkdirSync(bin);
    symlinkSync("../typescript/bin/tsc", join(bin, "tsc"));
    checkTools(bin);
    const { size, ...task } = scenarios[pair.scenario];
    const [packages, suites] = sizes[size];
    return {
      ...task,
      root,
      home,
      cache,
      cleanup,
      digest: fingerprint,
      total: packages * suites,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
function validatePlan(
  rows: readonly { key: string; build: string; cache: string }[],
) {
  if (!rows.length || new Set(rows.map((row) => row.key)).size !== rows.length)
    throw Error("Missing or duplicate session keys");
  if (!rows[0]!.build || rows.some((row) => row.build !== rows[0]!.build))
    throw Error("Missing or mismatched builds");
  if (
    rows.some((row) => !row.cache) ||
    new Set(rows.map((row) => resolve(row.cache))).size !== rows.length
  )
    throw Error("Shared or missing cache");
}
export function validateSessions(
  rows: readonly { key: string; build: string; cache: string }[],
) {
  validatePlan(rows);
  const ids = rows.map(({ cache }) => {
    const stat = statSync(cache, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) throw Error("Missing cache directory");
    return stat.dev + ":" + stat.ino;
  });
  if (new Set(ids).size !== ids.length) throw Error("Shared cache directory");
}
export function fieldPlan(
  args: string[],
  output = join(repository, "bin/benchmarks/field"),
) {
  const phase = args[args.indexOf("--phase") + 1],
    seed = Number(args[args.indexOf("--seed") + 1]);
  if (args[0] !== "plan" || (phase !== "pilot" && phase !== "full"))
    throw Error("Expected field plan --phase pilot|full --seed N");
  const pairs = planPairs(phase, seed);
  const builds = environment();
  const sessions = pairs.flatMap((pair) =>
    pair.order.map((arm) => ({
      key: pair.key + "-" + arm,
      cache: pair.key + "-" + arm + "/cache",
      build: hash(JSON.stringify(builds)),
    })),
  );
  validatePlan(sessions);
  const revision = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
    cwd: repository,
  });
  if (!revision.success) throw Error("Missing revision");
  const runId = randomUUID();
  const dir = join(output, runId);
  mkdirSync(dir, { recursive: true });
  const summary = {
    runId,
    phase,
    seed,
    pairs: pairs.length,
    sessions: sessions.length,
    roleAssignments: sessions.length * 4,
  };
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify(
      {
        schemaVersion: 1,
        runId,
        phase,
        seed,
        pairs,
        sessions,
        builds,
        host: hash(hostname()),
        revision: revision.stdout.toString().trim(),
        createdAt: new Date().toISOString(),
        flags: ["--phase", phase, "--seed", String(seed)],
      },
      null,
      2,
    ),
    { flag: "wx" },
  );
  console.log(JSON.stringify(summary));
  return summary;
}
