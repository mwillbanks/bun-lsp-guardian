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
    const initial = await client.call("get_status");
    expect(initial.status).toBe("PASS");
    save("dist/lib.ts", "export const value: string = 1;");
    const broken = await client.call("get_status");
    expect(broken.status).toBe("FAIL");
    expect(
      broken.providers.types.diagnostics.some((d) => Number(d.code) === 2322),
    ).toBe(true);
    expect(broken.revision).not.toBe(initial.revision);
    rmSync(join(root, "dist/lib.ts"));
    const deleted = await client.call("get_status");
    expect(deleted.status).not.toBe("PASS");
    expect(deleted.revision).not.toBe(broken.revision);
    save("dist/lib.ts", valid);
    const restored = await client.call("get_status");
    expect(restored.status).toBe("PASS");
    expect(restored.revision).toBe(initial.revision);
    save("dist/lib.ts", "export const value: string = 1;");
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
  } finally {
    await coordinator.close();
    rmSync(root, { recursive: true, force: true });
  }
});
