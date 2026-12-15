import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir, cpus, release } from "node:os";
import { join, resolve } from "node:path";
import { connect } from "../../tests/integration/mcp-client";
import { control } from "./controls";
import { generate } from "./generate";
import { edit, target } from "./workloads";

const modes = ["packed", "native", "targeted-cli"] as const;
type Mode = (typeof modes)[number];
const native = resolve(import.meta.dir, "../../bin/mcp-lsp-bridge");
const sha = async (path: string) =>
  Bun.SHA256.hash(await Bun.file(path).arrayBuffer(), "hex");

function run(cwd: string, ...args: string[]) {
  const result = Bun.spawnSync([process.execPath, ...args], {
    cwd,
    timeout: 120000,
  });
  assert.equal(
    result.exitCode,
    0,
    result.stderr.toString() + result.stdout.toString(),
  );
}

async function prepare(dir: string) {
  const tar = join(dir, "guardian.tgz");
  run(resolve(import.meta.dir, "../guardian"), "pm", "pack", "--filename", tar);
  const { devDependencies: deps } = await Bun.file(
    resolve(import.meta.dir, "../../package.json"),
  ).json();
  const tools = {
    typescript: deps.typescript,
    oxlint: deps.oxlint,
    "@types/bun": deps["@types/bun"],
  };
  await Bun.write(
    join(dir, "package.json"),
    JSON.stringify({
      private: true,
      dependencies: {
        ...tools,
        "@mwillbanks/bun-lsp-guardian": "file:./guardian.tgz",
      },
    }),
  );
  run(dir, "install", "--ignore-scripts", "--no-progress");
  return {
    tools,
    sha256: {
      native: await sha(native),
      packed: await sha(tar),
      lock: await sha(join(dir, "bun.lock")),
    },
  };
}

async function open(mode: Mode, modules: string, smoke: boolean) {
  const fixture = generate(smoke ? "small" : "large", false);
  let client: Awaited<ReturnType<typeof connect>> | undefined;
  async function close() {
    try {
      await client?.close();
    } finally {
      fixture.cleanup();
    }
  }
  try {
    symlinkSync(modules, join(fixture.root, "node_modules"), "dir");
    const start = performance.now();
    if (mode !== "targeted-cli")
      client = await connect(fixture.root, [
        mode === "native" ? native : join(modules, ".bin/guardian"),
      ]);
    let generation = -1;
    async function verify(cold: boolean) {
      if (!client) {
        await control(
          fixture.root,
          cold ? "cold" : "leaf",
          true,
          fixture.total,
        );
        return;
      }
      const result = await client.call(
        "get_status",
        cold ? {} : { scope: "affected", files: [target] },
      );
      assert.equal(
        result.status,
        "PASS",
        JSON.stringify(result).slice(0, 1000),
      );
      assert.equal(result.verifiedGeneration, result.generation);
      assert.ok(result.generation > generation);
      generation = result.generation;
      if (cold) assert.equal(result.executedFiles.length, fixture.total);
      else
        assert.deepEqual(result.executedFiles, [
          target.replace(".ts", ".test.ts"),
        ]);
    }
    await verify(true);
    const startupMs = performance.now() - start;
    const samplesMs: number[] = [];
    return {
      close,
      async leaf(seq: number) {
        const before = performance.now();
        edit(fixture, "leaf", seq);
        await verify(false);
        if (seq > 5) samplesMs.push(performance.now() - before);
      },
      summary() {
        const sorted = [...samplesMs].sort((a, b) => a - b);
        const percentile = (q: number) =>
          sorted[Math.ceil(q * sorted.length) - 1];
        return {
          mode,
          startupMs,
          startupSuites: fixture.total,
          suitesPerEdit: 1,
          passed: samplesMs.length,
          p50Ms: percentile(0.5),
          p95Ms: percentile(0.95),
          samplesMs,
        };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function launch(smoke: boolean) {
  const dir = mkdtempSync(join(tmpdir(), "guardian-launch-"));
  const active: Awaited<ReturnType<typeof open>>[] = [];
  const failures: unknown[] = [];
  try {
    const metadata = await prepare(dir);
    for (const mode of modes)
      active.push(await open(mode, join(dir, "node_modules"), smoke));
    const trials = smoke ? 1 : 30;
    for (let i = 0; i < trials + 5; i++) {
      const offset = i % active.length;
      for (const ctx of [...active.slice(offset), ...active.slice(0, offset)])
        await ctx.leaf(i + 1);
    }
    assert.equal(await sha(native), metadata.sha256.native);
    console.log(
      JSON.stringify(
        {
          ...metadata,
          bun: Bun.version,
          os: process.platform,
          release: release(),
          cpu: cpus()[0].model,
          smoke,
          warmups: 5,
          trials,
          target,
          limitations:
            "Synthetic repeated passing edits. One startup through full verification per mode. CLI knows the suite and runs incremental TypeScript and full lint. Excludes installation and build. Not a productivity estimate.",
          results: active.map((ctx) => ctx.summary()),
        },
        null,
        2,
      ),
    );
  } catch (error) {
    failures.push(error);
  }
  const closed = await Promise.allSettled(active.map((ctx) => ctx.close()));
  for (const result of closed)
    if (result.status === "rejected") failures.push(result.reason);
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length) throw new AggregateError(failures, "Launch failed");
}
