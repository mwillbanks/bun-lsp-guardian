import { version } from "../../packages/guardian/package.json";
import { expect, test } from "bun:test";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  chmodSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { listClients } from "../../packages/guardian/src/cli/catalog";
import { inspectLaunch } from "../../packages/guardian/src/cli/launch";
import {
  installer,
  menu,
  conflictPrompt,
} from "../../packages/guardian/src/cli/installer";
import {
  dockerProfiles,
  dockerProfile,
} from "../../packages/guardian/src/cli/docker";
import { command } from "../../packages/guardian/src/cli";
import { doctor, configure } from "../../packages/guardian/src/cli/config";
import { analytics } from "../../packages/guardian/src/cli/analytics";
import { Database } from "bun:sqlite";
import {
  startAnalytics,
  telemetryContext,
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
    which: (name: string) =>
      ["bun", "guardian", "claude", "codex", "opencode"].includes(name)
        ? name
        : null,
    [Symbol.dispose]() {
      rmSync(home, { recursive: true, force: true });
    },
  };
}
const unused = async () => {};
test("launch diagnostics isolate malformed, disabled and broken interpreter registrations", () => {
  using c = fixture();
  for (const [entry, reason] of [
    [null, "malformed"],
    [{ enabled: false }, "disabled"],
    [{ type: "remote" }, "unsupported"],
    [{ command: "guardian", args: "--foo" }, "malformed"],
    [{ command: "guardian", cwd: "" }, "malformed"],
  ] as const)
    expect(inspectLaunch(c, entry, false).state).toBe(reason);
  expect(inspectLaunch(c, { command: "guardian" }, true).state).toBe(
    "malformed",
  );
  if (process.platform === "win32") return;
  const wrapper = join(c.root, "guardian");
  const context = {
    ...c,
    which: (name: string, options?: { PATH?: string }) => {
      if (name === "guardian") return wrapper;
      if (name === "/usr/bin/env") return name;
      return name === "bun" && options?.PATH === "fixture" ? "bun" : null;
    },
  };
  const entry = { command: ["guardian"], environment: { PATH: "fixture" } };
  for (const shebang of [
    "#!/usr/bin/env -S bun run",
    "#!/usr/bin/env bun",
    "#!/missing",
  ]) {
    writeFileSync(wrapper, shebang + "\n");
    chmodSync(wrapper, 0o755);
    expect(inspectLaunch(context, entry, true).state).toBe(
      shebang.includes("env") ? "ready" : "missing-interpreter",
    );
    expect(
      inspectLaunch(context, { command: "guardian", env: { PATH: "" } }, false)
        .state,
    ).toBe("missing-interpreter");
  }
});
test("catalog reports individual detection failures and preserves relocated homes", () => {
  using c = fixture();
  const context = {
    ...c,
    env: {
      CODEX_HOME: join(c.home, "codex"),
      XDG_CONFIG_HOME: join(c.home, "config"),
    },
    which: (name: string) => {
      if (name === "cursor" || name === "bun") throw Error("PATH inaccessible");
      return c.which(name);
    },
  };
  const rows = listClients(context);
  expect(rows.find((row) => row.id === "cursor")).toMatchObject({
    mode: "unknown",
    stage: "detect",
    detected: false,
  });
  expect(rows.find((row) => row.id === "opencode")?.global).toBe(
    join(c.home, "config/opencode/opencode.json"),
  );
  expect(rows.find((row) => row.id === "codex-cli")?.global).toBe(
    join(c.home, "codex/config.toml"),
  );
  expect(doctor(context).checks.bun).toBe(false);
});
test("rollback preserves aliases, conflicting scopes and custom client options", () => {
  using c = fixture();
  const global = join(c.home, ".claude.json");
  const project = join(c.root, ".mcp.json");
  const configureProject = () =>
    configure(
      c,
      ["--project", "--client", "claude", "--existing", "replace"],
      false,
    ).clients[0];
  const custom = JSON.stringify({
    mcpServers: {
      guardian: {
        command: "guardian",
        args: [],
        env: { GUARDIAN_SHARED: "1" },
        extra: true,
      },
    },
  });
  writeFileSync(global, custom);
  expect(configureProject().status).toBe("other-scope");
  expect(existsSync(project)).toBeFalse();
  writeFileSync(project, custom);
  expect(configureProject().status).toBe("duplicate");
  expect(configure(c, ["--client", "claude"], true).clients[0]).toMatchObject({
    status: "error",
    stage: "plan",
    reason: expect.stringContaining("custom registration"),
  });
  expect(readFileSync(global, "utf8")).toBe(custom);
  const alias = JSON.stringify({
    mcpServers: { checks: { command: "guardian" } },
  });
  writeFileSync(project, alias);
  expect(configureProject().status).toBe("alias");
  expect(readFileSync(project, "utf8")).toBe(alias);
  const nested = '{"mcp":{"guardian":{},"servers":{"guardian":{}}}}';
  const open = join(c.root, "opencode.json");
  writeFileSync(open, nested);
  expect(
    configure(c, ["--project", "--client", "opencode"], false).clients[0],
  ).toMatchObject({
    status: "error",
    stage: "inspect",
    reason: expect.stringContaining("Conflicting Guardian"),
  });
  expect(readFileSync(open, "utf8")).toBe(nested);
});

test("diagnose each client and provider without hiding healthy registrations", () => {
  using c = fixture();
  const root = c.root;
  mkdirSync(join(c.home, ".codex"));
  writeFileSync(join(c.home, ".codex/config.toml"), "[broken");
  mkdirSync(join(root, "node_modules/typescript"), { recursive: true });
  writeFileSync(join(root, "node_modules/typescript/package.json"), "{broken");
  const context = {
    ...c,
    env: { GUARDIAN_LINT: "off" },
    which(name: string) {
      if (name === "cursor") throw Error("Cannot read client PATH");
      return c.which(name);
    },
  };
  expect(configure(context, ["--client", "all"], false).clients).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ client: "cursor", stage: "detect" }),
      expect.objectContaining({ client: "codex-cli", stage: "inspect" }),
      expect.objectContaining({ client: "claude-code", status: "install" }),
    ]),
  );
  const result = doctor(context);
  expect(result.providers).toMatchObject({
    types: { state: "malformed" },
    lint: { state: "disabled" },
  });
  expect(doctor({ ...c, which: () => null }).providers.lint.state).toBe(
    "missing",
  );
  expect(result.registrations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ client: "cursor", stage: "detect" }),
      expect.objectContaining({ client: "codex-cli", stage: "inspect" }),
      expect.objectContaining({ client: "claude-code", global: true }),
    ]),
  );
});
test("setup and removal preserve unrelated servers mentioning Guardian", () => {
  using c = fixture();
  const path = join(c.root, ".mcp.json");
  const unrelated = {
    command: "node",
    args: ["server.js", "mcp-lsp-bridge.ts"],
    env: { PROJECT: "guardian" },
  };
  writeFileSync(path, JSON.stringify({ mcpServers: { checks: unrelated } }));
  const args = ["--project", "--client", "claude"];

  for (const [remove, status] of [
    [false, "install"],
    [true, "remove"],
  ] as const) {
    expect(configure(c, args, remove).clients[0].status).toBe(status);
    const { mcpServers } = JSON.parse(readFileSync(path, "utf8"));
    expect(mcpServers.checks).toEqual(unrelated);
    expect(Object.hasOwn(mcpServers, "guardian")).toBe(!remove);
  }
});

test("preserve Guardian aliases across launch wrappers and configuration scopes", () => {
  using c = fixture();
  const json = join(c.root, "opencode.json");
  const jsonc = json + "c";
  const args = ["--project", "--client", "opencode"];
  const alias = (command: string[]) =>
    JSON.stringify({ mcp: { checks: { type: "local", command } } });
  const wrapped = [
    ["C:\\tools\\guardian.exe"],
    ["bin/mcp-lsp-bridge"],
    ["env", "GUARDIAN_SHARED=1", "guardian"],
    ["env", "--", "PROJECT=guardian", "guardian"],
    ["bun", "run", "/checkout/mcp-lsp-bridge.ts"],
    ["bunx", "--bun", "@mwillbanks/bun-lsp-guardian@latest"],
    ["bun", "x", "@mwillbanks/bun-lsp-guardian"],
    ["npx", "-y", "@mwillbanks/bun-lsp-guardian"],
    ["npm", "exec", "--", "@mwillbanks/bun-lsp-guardian"],
    ["bunx", "--package", "@mwillbanks/bun-lsp-guardian", "guardian"],
    [
      "npm",
      "exec",
      "--package=@mwillbanks/bun-lsp-guardian",
      "--package=chalk",
      "--",
      "guardian",
    ],
  ];
  for (const command of [
    ["env", "--", "PROJECT=guardian", "node", "guardian"],
    ["bunx", "other", "--package", "@mwillbanks/bun-lsp-guardian"],
    [
      "npm",
      "exec",
      "--package=@mwillbanks/bun-lsp-guardian",
      "--",
      "node",
      "guardian",
    ],
  ]) {
    writeFileSync(json, alias(command));
    expect(configure(c, [...args, "--dry-run"], false).clients[0].status).toBe(
      "install",
    );
  }
  for (const command of wrapped) {
    const source = alias(command);
    writeFileSync(json, source);
    expect(configure(c, args, false).clients[0].status).toBe("alias");
    expect(readFileSync(json, "utf8")).toBe(source);
  }
  const jsoncSource = "// preserve the alias\n" + alias(["guardian"]);
  writeFileSync(jsonc, jsoncSource);
  expect(configure(c, args, false).clients[0].status).toBe("duplicate");
  expect(readFileSync(json, "utf8")).toBe(alias(wrapped.at(-1)!));
  expect(readFileSync(jsonc, "utf8")).toBe(jsoncSource);

  const codex = join(c.home, ".codex/config.toml");
  mkdirSync(join(c.home, ".codex"));
  const toml =
    '# preserve the alias\n[mcp_servers.checks]\ncommand = "bun"\nargs = ["mcp-lsp-bridge.ts"]\n';
  writeFileSync(codex, toml);
  expect(
    configure(c, ["--project", "--client", "codex"], false).clients[0].status,
  ).toBe("other-scope");
  expect(readFileSync(codex, "utf8")).toBe(toml);
});

test("preserve conflicting OpenCode files and report hosted connectors", () => {
  using c = fixture();
  const json = join(c.root, "opencode.json");
  const jsonc = json + "c";
  const settings =
    '{"mcp":{"guardian":{"type":"local","command":["guardian"]}}}';
  writeFileSync(json, settings);
  writeFileSync(jsonc, "// keep\n" + settings);
  const result = configure(
    c,
    [
      "--project",
      "--client",
      "opencode,chatgpt,claude",
      "--existing",
      "replace",
    ],
    false,
  );
  expect(result.clients).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ client: "opencode", status: "duplicate" }),
      expect.objectContaining({
        client: "chatgpt",
        status: "unsupported",
        reason: expect.stringContaining("HTTPS"),
      }),
      expect.objectContaining({ client: "claude-code", status: "install" }),
    ]),
  );
  expect(readFileSync(json, "utf8")).toBe(settings);
  expect(readFileSync(jsonc, "utf8")).toBe("// keep\n" + settings);
});
test("select Grok Build without detecting or writing Cursor", () => {
  using c = fixture();
  const context = {
    ...c,
    which: (name: string) => (name === "grok-build" ? name : null),
  };
  const grok = join(c.home, ".grok/config.toml");
  const cursor = join(c.home, ".cursor/mcp.json");
  expect(
    listClients(context)
      .filter((row) => row.detected)
      .map((row) => row.id),
  ).toEqual(["grok"]);
  const args = ["--client", "grok-build,grok"];
  expect(configure(context, [...args, "--dry-run"], false).clients).toEqual([
    expect.objectContaining({ client: "grok", path: grok, status: "install" }),
  ]);
  expect(existsSync(grok)).toBe(false);
  configure(context, args, false);
  expect(readFileSync(grok, "utf8")).toContain("[mcp_servers.guardian]");
  expect(existsSync(cursor)).toBe(false);
});
test("reject replacement with duplicate keys anywhere within a Guardian entry", () => {
  using c = fixture();
  const codex = join(c.home, ".codex/config.toml");
  const cursor = join(c.home, ".cursor/mcp.json");
  const opencode = join(c.home, ".config/opencode/opencode.jsonc");
  mkdirSync(join(cursor, ".."), { recursive: true });
  mkdirSync(join(opencode, ".."), { recursive: true });
  const json =
    '{"mcpServers":{"guardian":{"command":"first","command":"second"}}}';
  const jsonc =
    '{ // preserve comments\n"mcp":{"servers":{"guardian":{"type":"local","command":["custom"],"settings":[{"deep":{"same":1,"s\\u0061me":2}}]}}}}';
  writeFileSync(cursor, json);
  writeFileSync(opencode, jsonc);
  const result = configure(
    c,
    ["--client", "cursor,opencode,codex", "--existing", "replace"],
    false,
  );
  for (const client of ["cursor", "opencode"]) {
    expect(result.clients).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          client,
          stage: "inspect",
          reason: expect.stringContaining("Duplicate"),
        }),
      ]),
    );
  }
  expect(readFileSync(cursor, "utf8")).toBe(json);
  expect(readFileSync(opencode, "utf8")).toBe(jsonc);
  expect(readFileSync(codex, "utf8")).toContain("[mcp_servers.guardian]");
});
test("diagnose launch paths without executing registrations", () => {
  using c = fixture();
  const config = join(c.home, ".codex/config.toml");
  const bin = join(c.root, "a path with spaces");
  const bun = join(bin, "bun");
  const script = join(bin, "mcp-lsp-bridge.ts");
  mkdirSync(bin);
  writeFileSync(bun, "binary");
  writeFileSync(script, "#!/missing-interpreter\n");
  const nonExecutable = join(bin, "guardian");
  writeFileSync(nonExecutable, "binary", { mode: 0o644 });
  chmodSync(bun, 0o755);
  chmodSync(script, 0o755);
  mkdirSync(join(c.home, ".codex"));
  const launch = (entry: object) => {
    writeFileSync(
      config,
      Bun.TOML.stringify({ mcp_servers: { guardian: entry } }),
    );
    const row = doctor({
      ...c,
      which(name, options) {
        if (name === "guardian" && options?.PATH === "") return null;
        if ([bun, script, nonExecutable].includes(name)) return name;
        return c.which(name);
      },
    }).registrations.find((x) => x.client === "codex-cli");
    return row && "launch" in row ? row.launch : undefined;
  };
  expect(launch({ command: "guardian", cwd: "deleted" })?.state).toBe(
    "missing-cwd",
  );
  expect(launch({ command: "guardian", env: { PATH: "" } })?.state).toBe(
    "missing-executable",
  );
  expect(
    launch({ command: bun, args: [script + "/old/mcp-lsp-bridge.ts"] })?.state,
  ).toBe("missing-source");
  expect(launch({ command: bun, args: [script] })).toMatchObject({
    state: "ready",
    kind: "source",
  });
  if (process.platform !== "win32") {
    expect(launch({ command: script })?.state).toBe("missing-interpreter");
    expect(launch({ command: nonExecutable })?.state).toBe("not-executable");
  }
  expect(existsSync(join(c.home, ".guardian-analytics"))).toBe(false);
});
test("conflict prompt accepts only available choices", () => {
  const decide = conflictPrompt(() => " Migrate ");
  expect(decide("test", "config", ["replace", "skip"])).toBe("skip");
  expect(decide("test", "config", ["migrate", "replace", "skip"])).toBe(
    "migrate",
  );
  expect(
    conflictPrompt(() => null)("test", "config", ["replace", "skip"]),
  ).toBe("skip");
});
test("setup isolates malformed files and reviews conflicts after installation", () => {
  using c = fixture();
  mkdirSync(join(c.home, ".codex"));
  const path = join(c.home, ".codex/config.toml");
  writeFileSync(path, "[broken");
  const result = installer(c, ["--dry-run"], (items) => items);
  expect(result).toContain("Skipped 1");
  writeFileSync(path, '[mcp_servers.guardian]\ncommand = "/old/guardian"');
  const summary = installer(
    {
      ...c,
      decide() {
        expect(existsSync(join(c.home, ".claude.json"))).toBe(true);
        return "migrate";
      },
    },
    [],
    (items) => {
      expect(items.some((x) => x.label.includes("Review existing"))).toBe(true);
      return items;
    },
  );
  expect(summary).toContain("Migrated 1");
  expect(installer(c, [], (items) => items)).toContain("No selectable clients");
});
test("terminal navigation restores cooked mode on confirm, cancel and EOF", () => {
  const run = (keys: string) => {
    const raw: boolean[] = [];
    const items = ["a", "b"].map((label) => ({ label, selected: false }));
    const result = menu(items, {
      raw(on) {
        raw.push(on);
        return process.stdin;
      },
      read(buf) {
        const n = buf.write(keys.slice(0, 1));
        keys = keys.slice(1);
        return n;
      },
      print: () => true,
    });
    expect(raw).toEqual([true, false]);
    return result?.map((x) => x.label);
  };
  expect(run("\x1b[A \r")).toEqual(["b"]);
  expect(run("aa\x1b[B \n")).toEqual(["b"]);
  expect(run("q")).toBeUndefined();
  expect(run("")).toBeUndefined();
});
test("setup previews profiles, skips conflicts and supports unattended discovery", async () => {
  using c = fixture();
  const catalog = listClients(c).map((x) => ({
    ...x,
    detected: ["docker", "codex-cli", "lm-studio"].includes(x.id),
  }));
  const profiles = () =>
    dockerProfiles(() =>
      JSON.stringify([{ id: "dev" }, { id: "bad id" }, { id: "test" }]),
    );
  expect(profiles()).toEqual(["dev", "test"]);
  const preview = installer(
    c,
    ["--dry-run"],
    (items) => items,
    profiles,
    (ctx, args) =>
      dockerProfile(ctx, args, () => {
        if (args.includes("test")) throw Error("conflict");
        return '{"servers":[]}';
      }),
    catalog,
  );
  expect(preview).toContain("Docker dev · install");
  expect(preview).toContain("Docker test · skipped");
  expect(preview).toContain("Manual 1");
  expect(preview).toContain("ghcr.io/mwillbanks/bun-lsp-guardian:" + version);
  expect(installer(c, [], () => undefined)).toContain("Cancelled");
  const empty = installer(c, [], () => [], profiles, undefined, catalog);
  expect(empty).toContain("Installed 0");
  expect(empty).toContain("Skipped 3   Manual 1   Docker profiles 0");
  expect(empty).not.toContain("Restart");
  expect(installer(c, [], (items) => items)).toContain("Restart");
  expect(
    installer(
      c,
      [],
      (items) => items,
      () => {
        throw Error();
      },
      undefined,
      catalog,
    ),
  ).toContain("unavailable");
  expect(
    installer(
      c,
      [],
      (items) => items,
      () => [],
      undefined,
      catalog,
    ),
  ).toContain("no profiles");
  expect(await command(["setup", "--json"], unused, c)).toHaveProperty(
    "detected",
  );
  expect(
    await command(["setup"], unused, { ...c, env: { AI: "1" } }),
  ).toHaveProperty("detected");
});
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
  await command(["setup", "--client", "all"], unused, c);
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
  expect(configure(c, [], false).clients).toContainEqual(
    expect.objectContaining({
      client: "claude-code",
      stage: "inspect",
      reason: expect.stringContaining("Invalid"),
    }),
  );
  writeFileSync(file, '{"mcpServers":{"guardian":{"command":"custom"}}}');
  expect(configure(c, [], false).clients).toContainEqual(
    expect.objectContaining({ client: "claude-code", status: "skip" }),
  );
  expect(existsSync(join(c.home, ".codex/config.toml"))).toBe(true);
  configure(c, ["--client", "codex,opencode"], true);
  expect(configure(c, ["--client", "claude"], true).clients[0]).toMatchObject({
    stage: "plan",
    status: "error",
  });
  writeFileSync(file, "{}");
  writeFileSync(join(c.root, "opencode.jsonc"), "{broken");
  mkdirSync(join(c.root, ".mcp.json"));
  expect(configure(c, ["--project"], false).clients).toContainEqual(
    expect.objectContaining({
      client: "opencode",
      stage: "inspect",
      reason: expect.stringContaining("jsonc"),
    }),
  );
  expect(
    configure(c, ["--client", "claude", "--project"], false).clients[0],
  ).toMatchObject({
    stage: "inspect",
    reason: expect.stringContaining("regular"),
  });
});
test("discover installed clients, preview, select aliases and preserve JSONC", async () => {
  using c = fixture();
  const context = {
    ...c,
    which: (name: string) =>
      ["grok", "cursor-agent", "code", "opencode"].includes(name) ? name : null,
  };
  const configFile = join(c.home, ".config/opencode/opencode.jsonc");
  mkdirSync(join(configFile, ".."), { recursive: true });
  writeFileSync(
    configFile,
    '{\n// keep me\n"mcp":{"servers":{"other":{"command":["example"]},}},\n}',
  );
  const catalog = await command(["clients"], unused, context);
  expect(catalog).toMatchObject({
    clients: expect.arrayContaining([
      expect.objectContaining({ id: "cursor", detected: true }),
      expect.objectContaining({ id: "chatgpt", mode: "remote-only" }),
      expect.objectContaining({
        id: "github-copilot-coding-agent",
        mode: "hosted",
      }),
    ]),
  });
  expect(await command(["setup"], unused, context)).toHaveProperty("install");
  expect(existsSync(join(c.home, ".cursor"))).toBe(false);
  const selection = ["--client", "grok-build,cursor", "--client", "grok"];
  expect(configure(context, selection, false).clients).toHaveLength(2);
  expect(
    configure(context, selection, false).clients.every((x) => !x.changed),
  ).toBe(true);
  expect(() => configure(context, ["--client", "all,grok"], false)).toThrow();
  expect(
    configure(context, ["--client", "chatgpt"], false).clients[0].status,
  ).toBe("unsupported");
  const all = configure(context, ["--client", "all"], false);
  expect(all.clients.map((x) => x.client)).toEqual([
    "cursor",
    "vscode",
    "opencode",
    "grok",
  ]);
  expect(readFileSync(configFile, "utf8")).toContain("// keep me");
  expect(Bun.JSONC.parse(readFileSync(configFile, "utf8"))).toMatchObject({
    mcp: { servers: { guardian: { command: ["guardian"] } } },
  });
  expect(doctor(context).registrations.every((x) => x.global)).toBe(true);
  configure(context, ["--client", "all"], true);
  expect(readFileSync(configFile, "utf8")).not.toContain("guardian");
  expect(readFileSync(configFile, "utf8")).toContain("example");
  expect(readFileSync(join(c.home, ".grok/config.toml"), "utf8")).toBe("");
});
test("profile operations scope mounts, refuse conflicts and remove only the matching server", () => {
  using context = fixture();
  const c = { ...context, root: join(context.home, "project with spaces") };
  mkdirSync(c.root);
  const args = ["--profile", "preview", "--image", "guardian:test"];
  let server: unknown;
  const run = (cmd: string[]) => {
    if (cmd[0] === "show")
      return JSON.stringify({
        servers: server ? [{ snapshot: { server } }] : [],
      });
    if (cmd[1] === "add")
      server = JSON.parse(readFileSync(new URL(cmd[4]), "utf8"));
    else server = undefined;
    return "";
  };
  expect(() => dockerProfile(c, ["setup"], run)).toThrow();
  expect(dockerProfile(c, ["setup", ...args, "--dry-run"], run).changed).toBe(
    true,
  );
  expect(server).toBeUndefined();
  const defaults = args.slice(0, 2);
  expect(() =>
    dockerProfile(c, ["setup", ...defaults, "--image"], run),
  ).toThrow();
  expect(dockerProfile(c, ["setup", ...defaults], run).image).toBe(
    "ghcr.io/mwillbanks/bun-lsp-guardian:" + version,
  );
  const catalog = listClients(c)
    .filter((item) => item.id === "docker")
    .map((item) => ({ ...item, detected: true }));
  const summary = installer(
    c,
    [],
    (items) => items,
    () => ["preview"],
    (ctx, selected) => dockerProfile(ctx, selected, run),
    catalog,
  );
  expect(summary).toContain("Docker preview · matched");
  expect(summary).toContain("Installed 0   Already current 1");
  expect(summary).not.toContain("Restart");
  expect(dockerProfile(c, ["remove", ...defaults], run).changed).toBe(true);
  dockerProfile(c, ["setup", ...args], run);
  expect(server).toMatchObject({ volumes: [c.root + ":/workspace:ro"] });
  expect(dockerProfile(c, ["setup", ...args], run).changed).toBe(false);
  expect(() =>
    dockerProfile({ ...c, root: c.root + "/other" }, ["remove", ...args], run),
  ).toThrow("Conflicting");
  const original = server;
  for (const servers of [
    [original, original],
    [{ ...(original as object), command: ["custom"] }],
  ]) {
    const calls: string[] = [];
    const inspect = (cmd: string[]) => {
      calls.push(cmd[0]);
      return JSON.stringify({
        servers: servers.map((server) => ({ snapshot: { server } })),
      });
    };
    for (const action of ["setup", "remove"])
      expect(() => dockerProfile(c, [action, ...args], inspect)).toThrow(
        "Conflicting",
      );
    expect(calls).toEqual(["show", "show"]);
  }
  dockerProfile(c, ["remove", ...args], run);
  expect(server).toBeUndefined();
});
test("honor alternate roots, reject ambiguous registrations, and keep matching absolute commands", () => {
  using c = fixture();
  const context = {
    ...c,
    env: {
      CODEX_HOME: join(c.home, "alt"),
      XDG_CONFIG_HOME: join(c.home, "xdg"),
    },
    which: (name: string) => (name === "guardian" ? "/bin/guardian" : null),
  };
  const result = configure(context, ["--client", "codex,opencode"], false);
  expect(result.clients.map((x) => x.path)).toEqual([
    join(c.home, "alt/config.toml"),
    join(c.home, "xdg/opencode/opencode.json"),
  ]);
  const file = result.clients[1].path!;
  writeFileSync(file + "c", "{}");
  expect(doctor(context).ok).toBe(false);
  expect(
    configure(context, ["--client", "opencode"], false).clients[0].status,
  ).toBe("matched");
  writeFileSync(file + "c", readFileSync(file));
  expect(
    configure(context, ["--client", "opencode"], false).clients[0].status,
  ).toBe("duplicate");
  writeFileSync(file, "{}");
  writeFileSync(
    file + "c",
    JSON.stringify({
      mcp: {
        guardian: {
          command: ["/bin/guardian"],
          type: "local",
          environment: { GUARDIAN_SHARED: "1" },
        },
      },
    }),
  );
  expect(
    configure(context, ["--client", "opencode"], false).clients[0].changed,
  ).toBe(false);
  expect(
    configure(context, ["--client", "opencode"], true).clients[0],
  ).toMatchObject({
    status: "error",
    reason: expect.stringContaining("custom"),
  });
  expect(() => configure(context, ["--client"], false)).toThrow("Expected");
  expect(() =>
    configure(context, ["--client", "grok", "--client", "unknown"], false),
  ).toThrow();
  expect(existsSync(join(c.home, ".grok"))).toBe(false);
});
test("install missing clients first, skip supersets, ask only for conflicts", () => {
  using c = fixture();
  const cursor = join(c.home, ".cursor/mcp.json"),
    claude = join(c.home, ".claude.json");
  mkdirSync(join(c.home, ".cursor"));
  const original = JSON.stringify({
    mcpServers: {
      guardian: {
        command: "guardian",
        args: [],
        timeout: 42,
        env: { GUARDIAN_SHARED: "1", EXTRA: "ok" },
      },
    },
  });
  writeFileSync(cursor, original);
  writeFileSync(
    claude,
    JSON.stringify({
      mcpServers: {
        guardian: { command: "guardian", timeout: 17, env: { OTHER: "keep" } },
      },
    }),
  );
  const args = ["--client", "claude,cursor,codex"];
  let calls = 0;
  const context = {
    ...c,
    decide: (id: string) => {
      expect(id).toBe("claude-code");
      expect(existsSync(join(c.home, ".codex/config.toml"))).toBe(true);
      calls++;
      return "migrate" as const;
    },
  };
  expect(
    configure(context, [...args, "--dry-run"], false).clients.map(
      (x) => x.status,
    ),
  ).toEqual(["matched", "conflict", "install"]);
  expect(calls).toBe(0);
  expect(configure(context, args, false).clients.map((x) => x.status)).toEqual([
    "matched",
    "migrate",
    "install",
  ]);
  expect(readFileSync(cursor, "utf8")).toBe(original);
  expect(
    JSON.parse(readFileSync(claude, "utf8")).mcpServers.guardian,
  ).toMatchObject({
    timeout: 17,
    env: { OTHER: "keep", GUARDIAN_SHARED: "1" },
  });
  expect(configure(context, args, false).clients.every((x) => !x.changed)).toBe(
    true,
  );
  expect(calls).toBe(1);
});
test("replace only on request and migrate TOML without changing neighboring clients", () => {
  using c = fixture();
  const p = join(c.home, ".grok/config.toml");
  mkdirSync(join(c.home, ".grok"));
  const other = '[mcp_servers.other]\ncommand="other"\n';
  const original =
    '[mcp_servers.guardian]\ncommand="/old/guardian"\ntimeout=9\n[mcp_servers.guardian.env]\nEXTRA="yes"\n' +
    other;
  writeFileSync(p, original);
  const args = ["--client", "grok", "--existing"];
  expect(() => configure(c, ["--existing", "replace"], false)).toThrow(
    "--existing requires --client",
  );
  expect(
    configure(c, [...args, "migrate", "--dry-run"], false).clients[0].changed,
  ).toBe(true);
  expect(readFileSync(p, "utf8")).toBe(original);
  configure(c, [...args, "migrate"], false);
  expect(Bun.TOML.parse(readFileSync(p, "utf8"))).toMatchObject({
    mcp_servers: {
      guardian: {
        timeout: 9,
        command: "guardian",
        env: { GUARDIAN_SHARED: "1", EXTRA: "yes" },
      },
      other: { command: "other" },
    },
  });
  writeFileSync(p, original.replace("/old/guardian", "custom"));
  expect(configure(c, [...args, "migrate"], false).clients[0]).toMatchObject({
    status: "skip",
    options: ["skip", "replace"],
  });
  expect(() => configure(c, [...args, "delete"], false)).toThrow();
  configure(c, [...args, "replace"], false);
  expect(readFileSync(p, "utf8")).toContain(other);
  expect(readFileSync(p, "utf8")).not.toContain("timeout");
  expect(configure(c, [...args, "replace"], false).clients[0].changed).toBe(
    false,
  );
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
test("counts a verification and its failed delivery once as a logical request", async () => {
  using c = fixture();
  const writer = startAnalytics(true, c.home)!;
  const context = telemetryContext("Grok", "2026-07-28", "compiled");
  writer.recordEvent({
    context,
    stage: "verification",
    reason: "verified",
    method: "get_status",
    outcome: "PASS",
    ms: 1,
  });
  writer.recordEvent({
    context,
    stage: "transport",
    reason: "disconnected",
    method: "tools/call",
    outcome: "error",
    ms: 2,
  });
  expect(await writer.close()).toBe(true);
  expect(analytics(c.home, [])).toMatchObject([
    {
      events: 2,
      requests: 1,
      executions: 1,
      verified_outcomes: 1,
      disconnections: 1,
    },
  ]);
  expect(analytics(c.home, ["export"])).toMatchObject([
    {
      call_key: context.callKey,
      client: "grok",
      protocol: "2026-07-28",
      build: "compiled",
    },
    {
      call_key: context.callKey,
      client: "grok",
      protocol: "2026-07-28",
      build: "compiled",
    },
  ]);
});
test("doctor validates tooling and reports conflicting scopes", async () => {
  using c = fixture();
  expect(await command(["--help"], unused)).toHaveProperty("commands");
  for (const [file, body] of [
    ["node_modules/typescript/package.json", '{"version":"7.0.2"}'],
    ["tsconfig.json", "{}"],
  ]) {
    mkdirSync(join(c.root, file, ".."), { recursive: true });
    writeFileSync(join(c.root, file), body, { mode: 0o755 });
  }
  const which = c.which;
  c.which = (name) => (name === "bun" ? Bun.which("bun") : which(name));
  expect(doctor(c).ok).toBe(true);
  configure(c, [], false);
  expect(
    configure(c, ["--project"], false).clients.every(
      (x) => x.status === "other-scope",
    ),
  ).toBe(true);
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
  db.exec(
    "INSERT INTO events VALUES(unixepoch(),'old-session','ping','ok',1,2,NULL,NULL,0)",
  );
  db.close();
  expect(() => analytics(c.home, ["duplicates"])).toThrow("fingerprints");
  expect(analytics(c.home, ["export"])).toMatchObject([{ operation: "ping" }]);
  const writer = startAnalytics(true, c.home)!;
  writer.record("get_status", "PASS", 1);
  expect(await writer.close()).toBe(true);
  expect(analytics(c.home, ["duplicates"])).toEqual([]);

  using legacy = new Database(
    join(c.home, ".guardian-analytics/events.sqlite"),
  );
  expect(legacy.query("PRAGMA table_info(events)").all()).toHaveLength(14);
  const positional =
    "INSERT INTO events VALUES(unixepoch(),'legacy','ping','ok',1,2,NULL,NULL,0,NULL,NULL,NULL,'codex',NULL)";
  legacy.exec(positional);
  expect(
    legacy.query("SELECT operation, client FROM events ORDER BY rowid").all(),
  ).toMatchObject([
    { operation: "ping", client: null },
    { operation: "get_status", client: "unknown" },
    { operation: "ping", client: "codex" },
  ]);
  expect(analytics(c.home, ["export"])).toMatchObject([
    { operation: "ping", call_key: null },
    { operation: "get_status", call_key: expect.any(String) },
    { operation: "ping", call_key: null },
  ]);
  expect(analytics(c.home, [])).toMatchObject([
    { events: 3, legacy_events: 2, requests: 1 },
  ]);
  // Legacy retention and a later insert must not leave stale context at a reused rowid.
  legacy.exec("DELETE FROM events WHERE rowid >= 2");
  legacy.exec(positional);
  expect(legacy.query("SELECT * FROM event_context").all()).toEqual([]);
  expect(analytics(c.home, [])).toMatchObject([
    { events: 2, legacy_events: 2, requests: 0 },
  ]);
});
