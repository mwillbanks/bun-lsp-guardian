import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { summarize } from "./compare";
import { sizes } from "./generate";

const size = process.argv[2];
if (size === "launch") {
  const { launch } = await import("./launch");
  await launch(process.argv.includes("--smoke"));
  process.exit(0);
}
if (size === "team") {
  const { qualifyTeam } = await import("./team");
  await qualifyTeam(process.argv.includes("--actor"));
  process.exit(0);
}
if (!Object.hasOwn(sizes, size)) throw Error("Specify small, medium or large");
const dir = resolve(import.meta.dir, "../../bin/benchmarks");
mkdirSync(dir, { recursive: true });
const warm = process.argv.includes("--warm");
const label = process.argv.find((arg) => arg.startsWith("--label="))?.slice(8);
if (label && !/^[a-zA-Z0-9_-]+$/.test(label))
  throw Error("Invalid output label");
const stem =
  size +
  (warm ? "" : "-controls") +
  (process.argv.includes("--serial") ? "-serial" : "") +
  (label ? "-" + label : "");
const path = resolve(dir, stem + ".jsonl");
const proc = Bun.spawn(
  [
    process.execPath,
    resolve(import.meta.dir, "measure.ts"),
    size,
    process.argv[3] ?? "30",
    warm ? "--warm" : "--controls",
    ...(process.argv.includes("--serial") ? ["--serial"] : []),
  ],
  { stdout: Bun.file(path), stderr: "inherit" },
);
const code = await proc.exited;
if (code !== 0) throw Error("Benchmark failed; retained " + path);
const summary = summarize(await Bun.file(path).text());
await Bun.write(resolve(dir, stem + ".json"), JSON.stringify(summary, null, 2));
console.log(
  size,
  summary.summary.map((s) => ({
    mode: s.mode,
    sessionMs: s.sessionMean,
    leafMs: s.actions.leaf.p50,
    vsFull: s.vsFull,
  })),
);
