import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Coordinator } from "../../packages/guardian/src/verification/coordinator";
import { connect } from "./mcp-client";
import { acceptanceSession } from "../../packages/opencode-guardian/src/session";

test("consumer acceptance tracks imported assets and fences edits after verification", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "guardian-accept-")));
  let client: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "dist/lib.ts"), "export const value = 1;");
    writeFileSync(
      join(root, "check.test.ts"),
      `import { test, expect } from "bun:test";
      import { value } from "./dist/lib";
      import notes from "./notes.md" with { type: "text" };
      test("value", () => expect(notes.length + value).toBeGreaterThan(1));`,
    );
    const notes = join(root, "notes.md");
    writeFileSync(notes, "initial");
    const bridge = await connect(root, undefined, {
      ...process.env,
      GUARDIAN_TYPES: "off",
      GUARDIAN_SHARED: "0",
    });
    client = bridge;
    const requested: string[][] = [];
    const session = acceptanceSession(
      root,
      {
        assertConnected() {},
        async status(files) {
          requested.push(files);
          return bridge.call("get_status", { scope: "affected", files });
        },
      },
      ["signoff"],
      "consumer",
    );
    const signal = new AbortController().signal;
    expect(session.hasChanges()).toBe(false);
    writeFileSync(notes, "updated");
    expect(session.hasChanges()).toBe(true);
    expect(
      await session.boundary("signoff", false, signal, () => {}),
    ).toMatchObject({ success: true, reused: false });
    expect(requested).toEqual([["notes.md"]]);
    writeFileSync(join(root, "dist/lib.ts"), "export const value = 2;");
    expect(
      await session.boundary("signoff", false, signal, () =>
        writeFileSync(notes, "raced"),
      ),
    ).toMatchObject({ success: false });
    expect(requested[1]).toEqual(["dist/lib.ts", "notes.md"]);
  } finally {
    await client?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("bridge tracks transitive generated edits, deletion and recreation", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "guardian-generated-")));
  const save = (file: string, source: string) =>
    writeFileSync(join(root, file), source);
  let client: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    symlinkSync(
      join(import.meta.dir, "../../node_modules"),
      join(root, "node_modules"),
      "junction",
    );
    mkdirSync(join(root, "dist"));
    save(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          module: "ESNext",
          moduleResolution: "bundler",
          types: ["bun"],
          skipLibCheck: true,
          noEmit: true,
        },
        include: ["check.test.ts"],
      }),
    );
    save(
      "check.test.ts",
      `import { test, expect } from "bun:test";
      import { value } from "./dist/entry";
      test("value", () => expect(value).toBe(1));`,
    );
    save("dist/entry.ts", 'export { value } from "./lib";');
    const valid = "export const value: number = 1;";
    save("dist/lib.ts", valid);
    client = await connect(root, undefined, {
      ...process.env,
      GUARDIAN_TYPES: "on",
      GUARDIAN_LINT: "on",
    });
    save("README.md", "notes");
    save("dist/unrelated.ts", "export {};");
    const docs = await client.call("get_status", {
      scope: "affected",
      files: ["README.md"],
      compact: true,
    });
    expect(docs).toMatchObject({
      status: "ERROR",
      workspaceStatus: "UNVERIFIED",
      selected: 0,
      pending: 1,
      reason: "No applicable tests",
      verifiedGeneration: null,
    });
    const mixed = await client.call("get_status", {
      scope: "affected",
      files: ["README.md", "dist/unrelated.ts", "dist/lib.ts"],
      compact: true,
    });
    expect(mixed).toMatchObject({
      status: "PASS",
      selected: 1,
      skippedTargets: [
        { file: "README.md", reason: "non-input" },
        { file: "dist/unrelated.ts", reason: "ignored" },
      ],
    });
    const initial = await client.call("get_status");
    expect(initial.status).toBe("PASS");
    const invalid =
      'export const value: string = 1; function use(x: number) { return x; } use("wrong");';
    save("dist/lib.ts", invalid);
    const broken = await client.call("get_status");
    expect(broken.status).toBe("FAIL");
    expect(
      broken.providers.types.diagnostics.some((d) => Number(d.code) === 2322),
    ).toBe(true);
    expect(
      broken.providers.types.diagnostics.some((d) => Number(d.code) === 2345),
    ).toBe(true);
    expect(broken.revision).not.toBe(initial.revision);
    expect(await client.call("get_details", { id: mixed.id })).toMatchObject({
      revision: initial.revision,
      status: "PASS",
      skippedTargets: mixed.skippedTargets,
    });
    rmSync(join(root, "dist/lib.ts"));
    const deleted = await client.call("get_status");
    expect(deleted.status).not.toBe("PASS");
    expect(deleted.revision).not.toBe(broken.revision);
    save("dist/lib.ts", valid);
    const restored = await client.call("get_status");
    expect(restored.status).toBe("PASS");
    expect(restored.revision).toBe(initial.revision);
    save("dist/lib.ts", invalid);
    const forced = await client.call("force_run");
    expect(forced.status).toBe("FAIL");
    expect(forced.revision).toBe(broken.revision);
    save("dist/entry.ts", valid);
    const detached = await client.call("get_status");
    expect(detached.status).toBe("PASS");
    save("dist/lib.ts", valid);
    expect((await client.call("get_status")).revision).toBe(detached.revision);
  } finally {
    await client?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("optional missing assets invalidate on creation and detach after import removal", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "guardian-optional-")));
  const coordinator = new Coordinator(root, undefined, { hermetic: true });
  const testPath = join(root, "optional.test.ts");
  try {
    writeFileSync(
      testPath,
      `import {test, expect} from "bun:test";
      test("asset is absent", () => {
        let found = false;
        try { require("./optional.md"); found = true; } catch {}
        expect(found).toBe(false);
      });`,
    );
    const initial = await coordinator.verify({ kind: "status" });
    expect(initial.status).toBe("PASS");
    expect(coordinator.tracksDependency("optional.md")).toBe(true);
    mkdirSync(join(root, "optional.md"));
    expect(coordinator.prepare().disk.fingerprint).toBe(initial.fingerprint);
    rmSync(join(root, "optional.md"), { recursive: true });
    writeFileSync(join(root, "optional.md"), "available");
    expect(coordinator.invalidate("optional.md")).toBe(true);
    const created = await coordinator.verify({ kind: "status" });
    expect(created.fingerprint).not.toBe(initial.fingerprint);
    expect(created).toMatchObject({ status: "FAIL", executed: 1 });
    writeFileSync(
      testPath,
      'import { test } from "bun:test"; test("independent", () => {});',
    );
    expect(
      await coordinator.verify({
        kind: "status",
        scope: "affected",
        files: ["optional.md"],
      }),
    ).toMatchObject({
      selected: 0,
      reason: "No applicable tests",
      skippedTargets: [{ file: "optional.md", reason: "non-input" }],
    });
    expect(coordinator.tracksDependency("optional.md")).toBe(false);
  } finally {
    await coordinator.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("missing alias candidates invalidate optional imports on creation", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "guardian-alias-")));
  const coordinator = new Coordinator(root, undefined, { hermetic: true });
  try {
    mkdirSync(join(root, "assets"));
    writeFileSync(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: { "@assets/*": ["assets/*", "preferred/*"] },
        },
      }),
    );
    writeFileSync(
      join(root, "alias.test.ts"),
      `import { test, expect } from "bun:test";
      test("asset is absent", () => {
        let found = false;
        try { require("@assets/optional.md"); found = true; } catch {}
        expect(found).toBe(false);
      });`,
    );
    const initial = await coordinator.verify({ kind: "status" });
    expect(initial.status).toBe("PASS");
    expect(coordinator.tracksDependency("assets/optional.md")).toBe(true);
    expect(coordinator.tracksDependency("preferred/optional.md")).toBe(true);
    writeFileSync(join(root, "assets/optional.md"), "available");
    const created = await coordinator.verify({ kind: "status" });
    expect(created.fingerprint).not.toBe(initial.fingerprint);
    expect(created).toMatchObject({ status: "FAIL", executed: 1 });
  } finally {
    await coordinator.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("saved package bin and generated dependencies invalidate Bun evidence", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "guardian-inputs-")));
  const coordinator = new Coordinator(root, undefined, { hermetic: true });
  const save = (file: string, source: string) =>
    writeFileSync(join(root, file), source);
  try {
    mkdirSync(join(root, "pkg/bin"), { recursive: true });
    mkdirSync(join(root, "dist"));
    save("pkg/package.json", '{"name":"sample"}');
    save(
      "pkg/cli.test.ts",
      `import { test, expect } from "bun:test";
      import { value } from "./bin/cli.ts";
      test("cli", () => expect(value).toBe(1));`,
    );
    save("pkg/bin/cli.ts", "export const value = 1;");
    expect((await coordinator.verify({ kind: "status" })).status).toBe("PASS");
    expect((await coordinator.verify({ kind: "status" })).executed).toBe(0);
    save("pkg/bin/cli.ts", "export const value = 22;");
    expect((await coordinator.verify({ kind: "status" })).status).toBe("FAIL");
    save("dist/lib.ts", "export const value = 1;");
    save("pkg/bin/cli.ts", 'export { value } from "../../dist/lib.ts";');
    expect((await coordinator.verify({ kind: "status" })).status).toBe("PASS");
    save("dist/lib.ts", "export const value = 22;");
    expect((await coordinator.verify({ kind: "status" })).status).toBe("FAIL");
    save("notes.md", "first");
    save(
      "pkg/cli.test.ts",
      `import {test,expect} from "bun:test";
      import notes from "../notes.md" with {type:"text"};
      test("asset",()=>expect(notes).toBe("first"));`,
    );
    const check = (...files: string[]) =>
      coordinator.verify({ kind: "status", scope: "affected", files });
    expect(await check("notes.md")).toMatchObject({
      status: "PASS",
      executed: 1,
    });
    expect(coordinator.tracksDependency("notes.md")).toBe(true);
    save("notes.md", "second");
    expect(coordinator.invalidate("notes.md")).toBe(true);
    expect(await check("notes.md")).toMatchObject({
      status: "FAIL",
      executed: 1,
    });
    save("renamed.md", "first");
    rmSync(join(root, "notes.md"));
    save(
      "pkg/cli.test.ts",
      `import {test,expect} from "bun:test";
      import notes from "../renamed.md" with {type:"text"};
      test("renamed",()=>expect(notes).toBe("first"));`,
    );
    expect(await check("notes.md")).toMatchObject({
      status: "PASS",
      executed: 1,
    });
    symlinkSync("renamed.md", join(root, "current.md"));
    expect(await check("current.md")).toMatchObject({
      status: "PASS",
      selected: 1,
    });
    symlinkSync(
      join(import.meta.dir, "../../README.md"),
      join(root, "external.md"),
    );
    expect(await check("external.md")).toMatchObject({
      status: "ERROR",
      selected: 0,
    });
  } finally {
    await coordinator.close();
    rmSync(root, { recursive: true, force: true });
  }
});
