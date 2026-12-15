import { monitor } from "./resources";
import { cpus, totalmem, release } from "node:os";
import { resolve } from "node:path";
import { connect } from "../../tests/integration/mcp-client";
import { generate, sizes, type Size } from "./generate";
import { edit, session, target, type Action } from "./workloads";

const modes = process.argv.includes("--serial")
  ? process.argv.includes("--controls")
    ? (["serial", "source", "native"] as const)
    : (["full", "serial", "source", "native"] as const)
  : (["full", "source", "native"] as const);
type Mode = (typeof modes)[number];
const size = process.argv[2] as Size;
if (!Object.hasOwn(sizes, size)) throw Error("Specify small, medium or large");
const trials = Number(process.argv[3] ?? 30);
if (!Number.isSafeInteger(trials) || trials < 1)
  throw Error("Invalid trial count");
const independent = process.argv.includes("--controls");
const artifact = async () =>
  Bun.SHA256.hash(
    await Bun.file(
      resolve(import.meta.dir, "../../bin/mcp-lsp-bridge"),
    ).arrayBuffer(),
    "hex",
  );
const metadata = {
  independent,
  shared: process.env.GUARDIAN_SHARED === "1",
  modes: independent ? ["full-cli", "targeted-cli", ...modes] : [...modes],
  size,
  trials,
  bun: Bun.version,
  os: process.platform,
  release: release(),
  cpu: cpus()[0].model,
  ram: totalmem(),
  lock: Bun.hash(
    await Bun.file(resolve(import.meta.dir, "../../bun.lock")).text(),
  ).toString(),
  revision: process.env.GITHUB_SHA ?? "working-tree",
  seed: 42,
  artifact: await artifact(),
};
console.log(JSON.stringify({ metadata }));
const command = (mode: Mode) =>
  mode === "native" || mode === "serial"
    ? [resolve(import.meta.dir, "../../bin/mcp-lsp-bridge")]
    : [
        process.execPath,
        resolve(import.meta.dir, "../guardian/mcp-lsp-bridge.ts"),
      ];
async function open(mode: Mode, trial: number) {
  if ((await artifact()) !== metadata.artifact)
    throw Error("Build changed during benchmark");
  const fixture = generate(size);
  const start = performance.now();
  try {
    const client = await connect(fixture.root, command(mode), {
      ...process.env,
      GUARDIAN_SERIAL_PROVIDERS: mode === "serial" ? "1" : "0",
    });
    try {
      const result = await client.call("get_status");
      const ms = performance.now() - start;
      if (
        result.status !== "PASS" ||
        (result.passingFiles ??
          (result.testSummary as { passingFiles: number })?.passingFiles) !==
          fixture.total
      )
        throw Error(
          "cold verification failed: " + JSON.stringify(result).slice(0, 1400),
        );
      console.log(
        JSON.stringify({
          size,
          mode,
          trial,
          action: "cold",
          valid: true,
          ms,
          suites: fixture.total,
          executedFiles: result.executedFiles,
          artifact: metadata.artifact,
          bytes: Buffer.byteLength(JSON.stringify(result)),
        }),
      );
      return {
        fixture,
        client,
        mode,
        seq: 0,
        close: async () => {
          const closing = performance.now();
          try {
            await client.close();
            return performance.now() - closing;
          } finally {
            fixture.cleanup();
          }
        },
      };
    } catch (e) {
      await client.close();
      throw e;
    }
  } catch (e) {
    fixture.cleanup();
    throw e;
  }
}
async function measure(
  ctx: Awaited<ReturnType<typeof open>>,
  action: Action,
  trial: number,
  step: number,
) {
  const { fixture, client, mode } = ctx;
  const start = performance.now();
  edit(fixture, action, ++ctx.seq);
  const coverage = action === "coverage";
  const method = coverage
    ? "get_coverage"
    : mode === "full" || action === "full"
      ? "force_run"
      : "get_status";
  const result = await client.call(method, coverage ? { files: [target] } : {});
  const ms = performance.now() - start;
  const valid = coverage
    ? Array.isArray(result.uncoveredLines?.[target]) &&
      result.uncoveredLines[target].length === 0 &&
      result.status === "PASS" &&
      result.complete === true
    : result.status === (action === "fail" ? "FAIL" : "PASS") &&
      result.verifiedGeneration === result.generation;
  const expected =
    method === "force_run" || action === "shared" || action === "config"
      ? fixture.total
      : action === "noop"
        ? 0
        : 1;
  if (result.executedFiles?.length !== expected) {
    throw Error(
      action +
        ": expected " +
        expected +
        " suites, got " +
        result.executedFiles?.length,
    );
  }
  const row = {
    size,
    mode,
    trial,
    step,
    action,
    ms,
    valid,
    suites: result.executedFiles?.length,
    executedFiles: result.executedFiles,
    reused: result.reused ?? null,
    pending: result.pending ?? null,
    generation: result.generation,
    stale: result.status === "STALE",
    providersReused: result.providersReused,
    artifact: metadata.artifact,
    bytes: Buffer.byteLength(JSON.stringify(result)),
    calls: 1,
    status: result.status,
  };
  console.log(JSON.stringify(row));
  if (!valid)
    throw Error(
      "invalid verification: " + JSON.stringify(result).slice(0, 1200),
    );
}

const active = new Map<Mode, Awaited<ReturnType<typeof open>>>();
try {
  if (independent) {
    const { runControl } = await import("./controls");
    const variants = [...modes, "full-cli", "targeted-cli"] as const;
    for (let i = -Math.min(5, trials); i < trials; i++) {
      const offset = (i + 5) % variants.length;
      const order = [...variants.slice(offset), ...variants.slice(0, offset)];
      for (const mode of i % 2 ? order.reverse() : order) {
        if (mode === "full-cli" || mode === "targeted-cli") {
          await runControl(size, i, mode === "targeted-cli");
          continue;
        }
        const ctx = await open(mode, i);
        const metrics = monitor(ctx.client.pid);
        try {
          const actions: Action[] = [...session, "noop", "burst", "full"];
          for (const [step, action] of actions.entries())
            await measure(ctx, action, i, step);
        } finally {
          const shutdownMs = await ctx.close();
          console.log(
            JSON.stringify({
              mode,
              resources: metrics.stop(),
              iteration: i,
              shutdownMs,
            }),
          );
        }
      }
    }
  } else {
    const cold = Math.min(10, trials);
    for (let i = 0; i < cold; i++)
      for (const mode of i % 2 ? [...modes].reverse() : modes) {
        const ctx = await open(mode, i);
        if (i === cold - 1) active.set(mode, ctx);
        else await ctx.close();
      }
    const monitors = [...active.values()].map((ctx) => ({
      mode: ctx.mode,
      metrics: monitor(ctx.client.pid),
    }));
    try {
      await Bun.sleep(1000); // Isolated idle CPU observation, not a readiness wait.
      for (const { mode, metrics } of monitors)
        console.log(JSON.stringify({ mode, idleCpuSeconds: metrics.idle() }));
      for (let i = -Math.min(5, trials); i < trials; i++) {
        const offset = (i + 6) % modes.length;
        const order = [...modes.slice(offset), ...modes.slice(0, offset)];
        for (const mode of i % 2 ? order.reverse() : order) {
          const ctx = active.get(mode)!;
          const actions: Action[] = [...session, "noop", "burst", "full"];
          for (const [step, action] of actions.entries())
            await measure(ctx, action, i, step);
        }
      }
    } finally {
      for (const { mode, metrics } of monitors) {
        await active.get(mode)!.close();
        active.delete(mode);
        console.log(JSON.stringify({ mode, resources: metrics.stop() }));
      }
    }
  }
} catch (error) {
  console.log(JSON.stringify({ error: String(error), size }));
  throw error;
} finally {
  await Promise.allSettled([...active.values()].map((ctx) => ctx.close()));
}
