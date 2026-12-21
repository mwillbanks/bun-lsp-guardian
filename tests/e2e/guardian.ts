import { strict as assert } from "node:assert";
import { tmpdir } from "node:os";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { compare } from "../integration/audit";
import { connect } from "../integration/mcp-client";
import { revision, type Evidence } from "../integration/reference";
import { api, apiSource, branch, createConsumer, put, tests } from "./consumer";
import { scenarios } from "./scenarios";

type Client = Awaited<ReturnType<typeof connect>>;

async function race(root: string, client: Client) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const gate = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      started.resolve();
      await release.promise;
      return new Response("continue");
    },
  });
  const timer = setTimeout(
    () => started.reject(new Error("Forced runner did not reach gate")),
    20_000,
  );
  const original = readFileSync(join(root, tests[0]), "utf8");
  try {
    put(
      root,
      tests[0],
      original +
        'test("gate", async () => { await fetch("' +
        gate.url +
        '"); });\n',
    );
    const forced = client.call("force_run");
    const coverage = client.call("get_coverage", { files: [branch] });
    try {
      await Promise.race([
        started.promise,
        forced.then((result) => {
          throw Error("No gate: " + JSON.stringify(result));
        }),
      ]);
      put(root, api, apiSource + "// first\n");
      put(root, api, apiSource.replace("= value;", "= value + 2;"));
    } finally {
      release.resolve();
      await Promise.all([forced, coverage]);
    }
    const latest = await client.call("get_status");
    assert.equal(latest.status, "FAIL", JSON.stringify(latest));
    assert.notEqual(
      (await forced).status,
      "PASS",
      "certified a superseded run",
    );
  } finally {
    clearTimeout(timer);
    release.resolve();
    await gate.stop(true);
    put(root, tests[0], original);
    put(root, api, apiSource);
  }
  assert.equal((await client.call("get_status")).status, "PASS");
}

async function qualify(root: string, client: Client, manifest?: Evidence[]) {
  for (const [index, scenario] of scenarios.entries()) {
    scenario.mutate(root);
    const result = await client.call("get_status");
    const evidence = manifest?.[index];
    try {
      const expected = scenario.failed || scenario.provider ? "FAIL" : "PASS";
      assert.equal(result.status, expected, JSON.stringify(result));
      if (expected === "PASS") {
        assert.equal(result.verifiedGeneration, result.generation);
        assert.equal(result.passingFiles, scenario.inventory ?? tests.length);
      }
      if (manifest) {
        assert.ok(evidence);
        assert.equal(evidence.name, scenario.name);
        assert.equal(evidence.revision, revision(root));
        compare(result, evidence);
        const inventory = result.testSummary as { selected: number };
        assert.equal(inventory.selected, evidence.files.length);
        assert.deepEqual(result.selectedFiles, evidence.files);
        const ids = (values: Evidence["identities"]) =>
          values.map((v) => [v.file, v.test, v.failed].join(":")).sort();
        const selected = (result.identities as Evidence["identities"]).filter(
          (v) => evidence.selection.includes(v.file),
        );
        assert.deepEqual(ids(selected), ids(evidence.identities));
        if (
          scenario.failed &&
          !["crash", "two-crash", "delete"].includes(scenario.name)
        ) {
          const native = evidence.identities
            .filter((test) => test.failed)
            .map((test) => test.file + ":" + test.test);
          const guardian = (
            result.failingTests as { file: string; test: string }[]
          ).map((test) => test.file + ":" + test.test);
          assert.deepEqual(guardian.sort(), native.sort());
        }
      }
      if (scenario.affected)
        assert.deepEqual(
          [...result.executedFiles].sort(),
          [...scenario.affected].sort(),
        );
      if (scenario.provider)
        assert.equal(result.providers[scenario.provider].state, "FAIL");
      if (scenario.failed) {
        assert.equal(result.providers.tests.state, "FAIL");
        if (!["crash", "two-crash", "delete"].includes(scenario.name)) {
          const files = (result.failingTests as { file: string }[]).map(
            (f) => f.file,
          );
          assert.deepEqual(
            [...new Set(files)].sort(),
            [...scenario.failed].sort(),
          );
        }
      }
      if (scenario.name === "warning")
        assert.ok(
          result.providers.lint.diagnostics.some(
            (d) => d.severity === "warning",
          ),
        );
      if (scenario.name === "cold") {
        const warm = await client.call("get_status");
        assert.equal(warm.status, "PASS");
        assert.equal(warm.runId, result.runId);
        assert.deepEqual(warm.executedFiles, []);
        await assert.rejects(client.call("unknown"));
        await assert.rejects(client.call("force_run", { files: 12 }));
      }
      if (
        scenario.name === "crash" ||
        scenario.name === "two-crash" ||
        scenario.name === "two-mismatch"
      ) {
        for (const args of [{ files: scenario.failed }, {}]) {
          const check = await client.call("force_run", args);
          assert.equal(check.status, "FAIL", JSON.stringify(check));
        }
      }
      if (scenario.name === "branch") {
        for (const files of [[], [tests[2]], [branch, tests[2]]]) {
          const report = await client.call("get_coverage", { files });
          assert.equal(report.complete, true, JSON.stringify(report));
          assert.equal(typeof report.ownerId, "string");
          assert.equal(report.revision, report.fingerprint);
          assert.ok(report.uncoveredLines[branch].includes(5));
          if (files.length) assert.deepEqual(report.executedFiles, [tests[2]]);
        }
        const unrelated = await client.call("get_coverage", {
          files: [tests[4]],
        });
        assert.deepEqual(unrelated.executedFiles, [tests[4]]);
        assert.ok(!(branch in unrelated.uncoveredLines));
      }
      if (scenario.name === "two-mismatch") {
        const report = await client.call("get_coverage", { files: [api] });
        assert.equal(report.complete, false);
        assert.deepEqual(report.uncoveredLines, {});
      }
      if (scenario.coverage) {
        const report = await client.call("get_coverage", { files: [branch] });
        assert.equal(report.complete, true, JSON.stringify(report));
        const lines = report.uncoveredLines[branch] ?? [];
        assert.equal(lines.includes(5), scenario.name === "branch");
        if (evidence) {
          assert.deepEqual(lines, evidence.lines);
          assert.deepEqual(report.executedFiles, evidence.selection);
        }
        assert.equal(
          (await client.call("get_status")).passingFiles,
          tests.length,
        );
      }
    } catch (error) {
      console.error(
        JSON.stringify({ scenario: scenario.name, result, evidence }),
      );
      throw error;
    }
  }
  await race(root, client);
}

const command = process.argv[2] ? [resolve(process.argv[2])] : undefined;
const referencePath = process.env.GUARDIAN_REFERENCE ?? "reference.json";
const manifest: Evidence[] | undefined = existsSync(referencePath)
  ? JSON.parse(readFileSync(referencePath, "utf8"))
  : undefined;
if (manifest) assert.equal(manifest.length, scenarios.length);
if (process.env.CI || process.env.GUARDIAN_REFERENCE)
  assert.ok(manifest, "Missing independent reference.json");
const root = await createConsumer();
try {
  const scoped = await connect(root, command);
  try {
    for (const args of [
      { scope: "affected" },
      { scope: "affected", files: [] },
      { files: [api] },
      { compact: 1 },
    ])
      await assert.rejects(scoped.call("get_status", args), /-32602/);
    const args = { scope: "affected", files: [api] };
    const first = await scoped.call("get_status", args);
    assert.equal(first.status, "PASS");
    assert.equal(first.workspaceStatus, "UNVERIFIED");
    assert.equal(first.pending, tests.length - 1);
    assert.deepEqual(first.executedFiles, [tests[0]]);
    const repeat = await scoped.call("get_status", { ...args, compact: true });
    assert.equal(repeat.executed, 0);
    assert.equal(repeat.reused, 1);
    assert.equal(repeat.workspaceStatus, "UNVERIFIED");
    const detail = await scoped.call("get_details", { id: repeat.id });
    assert.deepEqual(detail.executedFiles, []);
    assert.equal(detail.generation, first.generation);
    assert.equal(detail.ownerId, first.ownerId);
    assert.equal(repeat.ownerId, first.ownerId);
    assert.equal(repeat.revision, first.fingerprint);
    assert.equal(detail.revision, first.fingerprint);
    await assert.rejects(scoped.call("get_details", { id: "unknown" }));
    const second = await scoped.call("get_status", {
      scope: "affected",
      files: [branch],
    });
    assert.deepEqual(second.executedFiles, [tests[2]]);
    assert.equal(
      (await scoped.call("get_status")).executedFiles.length,
      tests.length - 2,
    );
    put(root, api, apiSource.replace("= value;", "= value + 1;"));
    const failed = await scoped.call("get_status", { ...args, compact: true });
    assert.equal(failed.status, "FAIL");
    assert.ok(Array.isArray(failed.added) && failed.added.length);
    const other = await scoped.call("get_status", {
      scope: "affected",
      files: [branch],
    });
    assert.equal(other.status, "PASS");
    assert.equal(other.workspaceStatus, "FAIL");
    put(root, api, apiSource);
    const repaired = await scoped.call("get_status", {
      ...args,
      compact: true,
    });
    assert.equal(repaired.status, "PASS");
    assert.deepEqual(repaired.cleared, failed.added);
    assert.notEqual(failed.revision, repaired.revision);
    assert.equal(repaired.revision, repeat.revision);
    assert.deepEqual(
      await scoped.call("get_details", { id: repeat.id }),
      detail,
    );
    assert.equal(
      (await scoped.call("force_run")).executedFiles.length,
      tests.length,
    );
  } finally {
    await scoped.close();
  }
  const client = await connect(root, command, {
    ...process.env,
    GUARDIAN_EVIDENCE: "1",
  });
  try {
    await qualify(root, client, manifest);
  } finally {
    await client.close();
  }
  assert.equal(existsSync(join(root, "node_modules/.bin/oxlint")), false);
  // Copy only the JS client. Never rename the native package in Bun's shared cache.
  const tools = mkdtempSync(join(tmpdir(), "guardian-missing-native-"));
  try {
    cpSync(
      join(root, "node_modules/typescript"),
      join(tools, "node_modules/typescript"),
      { recursive: true, dereference: true },
    );
    const missingNative = await connect(root, command, {
      ...process.env,
      GUARDIAN_TOOL_ROOT: tools,
    });
    try {
      const unavailable = await missingNative.call("get_status");
      assert.equal(
        unavailable.providers.types.state,
        "UNAVAILABLE",
        JSON.stringify(unavailable),
      );
      assert.equal(unavailable.providers.lint.state, "PASS");
      assert.equal(unavailable.verifiedGeneration, null);
    } finally {
      await missingNative.close();
    }
  } finally {
    rmSync(tools, { recursive: true, force: true });
  }
  const config = ".oxlintrc.json";
  const original = readFileSync(join(root, config), "utf8");
  const restarted = await connect(root, command);
  try {
    for (const bad of [
      "{broken",
      JSON.stringify({ ignorePatterns: ["**/*"] }),
    ]) {
      put(root, config, bad);
      const unavailable = await restarted.call("get_status");
      assert.equal(
        unavailable.providers.lint.state,
        "UNAVAILABLE",
        JSON.stringify(unavailable),
      );
      assert.equal(unavailable.verifiedGeneration, null);
    }
    put(root, config, original);
    const repaired = await restarted.call("get_status");
    assert.equal(repaired.status, "PASS", JSON.stringify(repaired));
  } finally {
    await restarted.close();
  }
  console.log(
    JSON.stringify({
      scenarios: scenarios.length,
      race: true,
      restart: true,
      independent: !!manifest,
    }),
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
