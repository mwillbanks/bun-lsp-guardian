import { expect, test } from "bun:test";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { command } from "../../packages/guardian/src/cli";
import { doctor, configure } from "../../packages/guardian/src/cli/config";
import { analytics } from "../../packages/guardian/src/cli/analytics";
import { Database } from "bun:sqlite";
import {
  startAnalytics,
  validRow,
} from "../../packages/guardian/src/mcp/telemetry";
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "guardian-cli-")),
    root = join(home, "project");
  mkdirSync(root);
  return {
    home,
    root,
    env: {},
    which: (name: string) => name,
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}
const unused = async () => {};
test("install and remove project and global settings without clobbering existing clients", async () => {
  using c = fixture();
  const global = join(c.home, ".claude.json"),
    toml = join(c.home, ".codex/config.toml");
  writeFileSync(global, '{"mcpServers":{"other":{"command":"example"}}}');
  mkdirSync(join(c.home, ".codex"));
  writeFileSync(toml, 'model = "mine"');
  expect(
    await command(["setup", "--client", "all", "--dry-run"], unused, c),
  ).toMatchObject({ dryRun: true });
  expect(existsSync(join(c.home, ".config/opencode/opencode.json"))).toBe(
    false,
  );
  await command(["setup"], unused, c);
  expect(configure(c, [], false).clients.every((x) => !x.changed)).toBe(true);
  expect(doctor(c).registrations.every((x) => x.global)).toBe(true);
  expect(await command(["doctor"], unused, c)).toMatchObject({ ok: false });
  expect(await command(["help"], unused, c)).toHaveProperty("commands");
  await expect(command(["bad"], unused, c)).rejects.toThrow();
  await command(["remove", "--client", "all"], unused, c);
  expect(readFileSync(toml, "utf8")).toBe('model = "mine"\n');
  expect(JSON.parse(readFileSync(global, "utf8"))).toEqual({
    mcpServers: { other: { command: "example" } },
  });
  configure(c, ["--project"], false);
  expect(doctor(c).registrations.every((x) => x.project)).toBe(true);
  configure(c, ["--project"], true);
});
test("reject invalid client, unsafe config and altered registrations before writing", () => {
  using c = fixture();
  expect(() => configure({ ...c, which: () => null }, [], false)).toThrow(
    "No clients",
  );
  expect(() => configure(c, ["--client", "other"], false)).toThrow();
  const file = join(c.home, ".claude.json");
  writeFileSync(file, '{"mcpServers":null}');
  expect(() => configure(c, [], false)).toThrow("Invalid");
  writeFileSync(file, '{"mcpServers":{"guardian":{"command":"custom"}}}');
  expect(() => configure(c, [], false)).toThrow("conflicting");
  expect(existsSync(join(c.home, ".codex/config.toml"))).toBe(false);
  expect(() => configure(c, ["--client", "claude"], true)).toThrow();
  writeFileSync(file, "{}");
  writeFileSync(join(c.root, "opencode.jsonc"), "{}");
  expect(() => configure(c, ["--project"], false)).toThrow("jsonc");
  mkdirSync(join(c.root, ".mcp.json"));
  expect(() =>
    configure(c, ["--client", "claude", "--project"], false),
  ).toThrow("regular");
});
test("scope and verdict come from the live MCP response", async () => {
  using c = fixture();
  for (const files of [[], ["a.ts"]]) {
    const response = {
      status: "PASS",
      scope: files.length ? "affected" : "workspace",
    };
    const result = await command(
      ["status", ...files],
      async (input, send) => {
        for await (const chunk of input!) {
          const req = JSON.parse(Buffer.from(chunk).toString());
          if (req.id === 2)
            expect(req.params.arguments).toEqual(
              files.length
                ? { compact: true, scope: "affected", files }
                : { compact: true },
            );
          await send!({ id: req.id, result: { structuredContent: response } });
        }
      },
      c,
    );
    expect(result).toEqual(response);
  }
  await expect(command(["status"], async () => {}, c)).rejects.toThrow(
    "could not verify",
  );
});
test("local reports aggregate anonymous requests without exposing file names", async () => {
  using c = fixture();
  expect(() => analytics(c.home, [])).toThrow("No local data");
  expect(() => analytics(c.home, ["bad"])).toThrow();
  const writer = startAnalytics(true, c.home)!;
  for (const ms of [1, 9, 3])
    writer.record(
      "get_status",
      "PASS",
      ms,
      0,
      {
        ownerId: "private",
        revision: "raw",
        executed: 1,
        reused: 2,
        providers: { types: { metrics: { reset: true } } },
      },
      { files: ["hidden.ts"] },
      "opencode",
    );
  expect(await writer.close()).toBe(true);
  expect(analytics(c.home, [])).toMatchObject([
    { events: 3, sessions: 1, reused: 6 },
  ]);
  expect(analytics(c.home, ["tools"])).toMatchObject([
    { operation: "get_status" },
  ]);
  expect(analytics(c.home, ["sessions"])).toHaveLength(1);
  expect(analytics(c.home, ["performance"])).toMatchObject([
    { p50_ms: 3, p95_ms: 9 },
  ]);
  expect(analytics(c.home, ["duplicates"])).toMatchObject([
    { calls: 3, repeated_requests: 2 },
  ]);
  const rows = await command(
    ["analytics", "export", "--format", "json"],
    unused,
    c,
  );
  expect(rows).toHaveLength(3);
  expect(rows).toContainEqual(
    expect.objectContaining({ client: "opencode", types_reset: "yes" }),
  );
  expect(JSON.stringify(rows)).not.toMatch(/private|raw|hidden/);
  expect(validRow(["ping", "ok", 1, 1, null, null, 0, "private"])).toBe(false);
});
test("doctor validates tooling and reports conflicting scopes", async () => {
  using c = fixture();
  expect(await command(["--help"], unused)).toHaveProperty("commands");
  for (const [file, body] of [
    ["node_modules/typescript/package.json", '{"version":"7.0.2"}'],
    ["tsconfig.json", "{}"],
    ["node_modules/.bin/oxlint", ""],
  ]) {
    mkdirSync(join(c.root, file, ".."), { recursive: true });
    writeFileSync(join(c.root, file), body);
  }
  expect(doctor(c).ok).toBe(true);
  configure(c, [], false);
  expect(() => configure(c, ["--project"], false)).toThrow(
    "already registered",
  );
  writeFileSync(
    join(c.root, ".mcp.json"),
    '{"mcpServers":{"other":{"command":"guardian"}}}',
  );
  expect(doctor(c).ok).toBe(false);
});
test("legacy events remain readable and upgrade automatically", async () => {
  using c = fixture();
  mkdirSync(join(c.home, ".guardian-analytics"), { mode: 0o700 });
  const db = new Database(join(c.home, ".guardian-analytics/events.sqlite"));
  db.exec(
    "CREATE TABLE events(ts INTEGER,session TEXT,operation TEXT,outcome TEXT,ms REAL,bytes INTEGER,executed INTEGER,reused INTEGER,dropped INTEGER)",
  );
  db.close();
  expect(() => analytics(c.home, ["duplicates"])).toThrow("fingerprints");
  expect(analytics(c.home, ["export"])).toEqual([]);
  expect(await startAnalytics(true, c.home)!.close()).toBe(true);
  expect(analytics(c.home, ["duplicates"])).toEqual([]);
});
