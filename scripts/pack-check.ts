import { strict as assert } from "node:assert";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Session } from "../packages/guardian/src/lsp/client";
import { createConsumer, put } from "../tests/e2e/consumer";
import { connect } from "../tests/integration/mcp-client";

const source = resolve(import.meta.dir, "../packages/guardian");
const intent = resolve(import.meta.dir, "../node_modules/.bin/intent");
const name = "@mwillbanks/bun-lsp-guardian";
const skills = ["setup", "affected", "handoff"];

function run(cwd: string, ...command: string[]) {
  const result = Bun.spawnSync(command, { cwd, timeout: 120_000 });
  assert.equal(
    result.exitCode,
    0,
    result.stderr.toString() + result.stdout.toString(),
  );
  return result.stdout.toString().trim();
}

const root = await createConsumer();
try {
  const output = mkdtempSync(join(tmpdir(), "guardian pack "));
  try {
    const tarball = join(output, "guardian.tgz");
    run(source, process.execPath, "pm", "pack", "--filename", tarball);
    if (Bun.argv[2] === "--output")
      await Bun.write(Bun.argv[3]!, Bun.file(tarball));
    const entries = run(output, "tar", "-tzf", tarball).split("\n").sort();
    const expected = [
      "package.json",
      "LICENSE",
      "README.md",
      "mcp-lsp-bridge.ts",
      "bun-test-lsp.ts",
      "adapter/index.js",
      "adapter/accept.js",
      ...skills.map((skill) => "skills/" + skill + "/SKILL.md"),
      "src/cli/clients.toml",
      ...new Bun.Glob("src/**/*.ts").scanSync({ cwd: source }),
    ];
    assert.deepEqual(entries, expected.map((path) => "package/" + path).sort());
    // Verify the public global CLI without modifying the user's Bun installation.
    const home = realpathSync(output);
    const install = join(home, ".bun");
    const bin = join(install, "bin");
    const env = {
      ...process.env,
      HOME: home,
      BUN_INSTALL: install,
      BUN_INSTALL_BIN: bin,
      BUN_INSTALL_GLOBAL_DIR: join(install, "install/global"),
      PATH: bin + ":" + process.env.PATH,
    };
    function globalBun(...args: string[]) {
      const result = Bun.spawnSync([process.execPath, ...args], {
        cwd: home,
        env,
        timeout: 120_000,
      });
      assert.equal(result.exitCode, 0, result.stderr.toString());
      return result.stdout.toString().trim();
    }
    assert.equal(globalBun("pm", "bin", "-g"), bin);
    globalBun("install", "-g", tarball);
    const executable = join(bin, "guardian");
    assert.equal(Bun.which("guardian", { PATH: env.PATH }), executable);
    assert.ok(realpathSync(executable).startsWith(home + "/"));
    const listing = Bun.spawnSync([executable, "clients"], {
      cwd: root,
      env,
      timeout: 10000,
    });
    assert.equal(listing.exitCode, 0, listing.stderr.toString());
    const ids = JSON.parse(listing.stdout.toString()).clients.map(
      (item: { id: string }) => item.id,
    );
    for (const id of ["cursor", "grok", "docker", "codex-cli"])
      assert.ok(ids.includes(id));
    const accept = join(bin, "guardian-accept");
    assert.ok(realpathSync(accept).startsWith(home + "/"));
    const unchanged = Bun.spawnSync(
      [accept, "--", process.execPath, "-e", "process.exit(0)"],
      { cwd: root, env, timeout: 30000 },
    );
    assert.equal(unchanged.exitCode, 0, unchanged.stderr.toString());
    assert.match(unchanged.stderr.toString(), /no verification claimed/i);
    const catalog = skills.map((skill) => name + "#" + skill);
    assert.deepEqual(
      run(root, executable, "skills", "list").split("\n"),
      catalog,
    );
    for (const id of catalog)
      assert.equal(
        run(root, executable, "skills", "load", id),
        (
          await Bun.file(
            join(source, "skills", id.split("#")[1]!, "SKILL.md"),
          ).text()
        ).trim(),
      );
    run(root, executable, "skills", "setup");
    const guidance = await Bun.file(join(root, "AGENTS.md")).text();
    assert.ok(guidance.includes("Reuse verified evidence"));
    assert.ok(guidance.includes("brief true"));
    assert.ok(guidance.includes("host-managed verification"));
    assert.ok(!catalog.some((id) => guidance.includes(id)));
    run(root, executable, "skills", "setup");
    assert.equal(await Bun.file(join(root, "AGENTS.md")).text(), guidance);
    const globalClient = await connect(root, [executable]);
    try {
      const status = await globalClient.call("get_status");
      assert.equal(status.status, "PASS", JSON.stringify(status));
    } finally {
      await globalClient.close();
    }

    const manifest = await Bun.file(join(root, "package.json")).json();
    manifest.devDependencies[name] = "file:" + tarball;
    put(root, "package.json", JSON.stringify(manifest));
    run(
      root,
      process.execPath,
      "install",
      "--ignore-scripts",
      "--linker=isolated",
    );
  } finally {
    rmSync(output, { recursive: true, force: true });
  }

  run(
    root,
    process.execPath,
    "-e",
    'import plugin from "@mwillbanks/bun-lsp-guardian/opencode";if(!plugin)throw Error("Missing adapter")',
  );
  const installed = join(root, "node_modules", name);
  const guardian = join(root, "node_modules/.bin/guardian");
  assert.notEqual(realpathSync(installed), realpathSync(source));
  assert.equal(
    realpathSync(guardian),
    realpathSync(join(installed, "mcp-lsp-bridge.ts")),
  );
  for (const skill of skills) {
    const path = run(root, intent, "load", name + "#" + skill, "--path");
    assert.equal(
      run(root, guardian, "skills", "load", name + "#" + skill),
      (await Bun.file(resolve(root, path)).text()).trim(),
    );
    assert.equal(
      realpathSync(resolve(root, path)),
      realpathSync(join(installed, "skills", skill, "SKILL.md")),
    );
  }

  const client = await connect(root, [guardian]);
  try {
    const result = await client.call("get_status");
    assert.equal(result.status, "PASS", JSON.stringify(result));
    for (const provider of ["tests", "types", "lint"])
      assert.equal(result.providers[provider].state, "PASS");
  } finally {
    await client.close();
  }

  const lsp = new Session([guardian, "--guardian-lsp"], root);
  try {
    await lsp.initialize();
    const result = await lsp.request<{ status: string }>("bunTest/status");
    assert.equal(result.status, "PASS", JSON.stringify(result));
    assert.equal(await lsp.request("shutdown"), null);
  } finally {
    lsp.close();
  }
  console.log(
    run(
      resolve(import.meta.dir, ".."),
      process.execPath,
      "tests/e2e/guardian.ts",
      guardian,
    ),
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
