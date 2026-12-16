import { dirname, join } from "node:path";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  existsSync,
} from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { record } from "../mcp/protocol";
const clients = ["codex", "claude", "opencode"] as const;
type Client = (typeof clients)[number];
export type Context = {
  home: string;
  root: string;
  env: NodeJS.ProcessEnv;
  which: (name: string) => string | null;
};
const env = { GUARDIAN_SHARED: "1" };
const block =
  '[mcp_servers.guardian]\ncommand = "guardian"\nenv = { GUARDIAN_SHARED = "1" }\n';
function config(c: Context, client: Client, project: boolean) {
  const dir = project ? c.root : c.home;
  if (client === "codex")
    return join(
      (!project && c.env.CODEX_HOME) || join(dir, ".codex"),
      "config.toml",
    );
  if (client === "claude")
    return join(dir, project ? ".mcp.json" : ".claude.json");
  return project
    ? join(dir, "opencode.json")
    : join(
        c.env.XDG_CONFIG_HOME || join(dir, ".config"),
        "opencode",
        "opencode.json",
      );
}
function inspect(c: Context, client: Client, project: boolean) {
  const path = config(c, client, project);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile())
    throw Error("Not a regular configuration file: " + path);
  if (client === "opencode" && existsSync(path + "c"))
    throw Error("Resolve existing opencode.jsonc before configuring Guardian");
  const before = stat ? readFileSync(path, "utf8") : "";
  const toml = client === "codex";
  const data = toml ? Bun.TOML.parse(before) : stat ? JSON.parse(before) : {};
  const key = toml ? "mcp_servers" : client === "claude" ? "mcpServers" : "mcp";
  if (!record(data) || (Object.hasOwn(data, key) && !record(data[key])))
    throw Error("Invalid configuration: " + path);
  const servers = (data[key] ?? {}) as Record<string, unknown>;
  const entry =
    client === "opencode"
      ? {
          type: "local",
          command: ["guardian"],
          environment: env,
          enabled: true,
        }
      : toml
        ? { command: "guardian", env }
        : { command: "guardian", args: [], env };
  const aliases = Object.keys(servers).filter(
    (name) =>
      name !== "guardian" && /\bguardian\b/.test(JSON.stringify(servers[name])),
  );
  const present = Object.hasOwn(servers, "guardian");
  const conflict =
    (present && !isDeepStrictEqual(servers.guardian, entry)) ||
    aliases.length > 0;
  return {
    path,
    present,
    conflict,
    plan(remove: boolean) {
      if (conflict)
        throw Error("Resolve conflicting Guardian registration in " + path);
      if (present === !remove) return { path, changed: false };
      let after: string;
      if (toml) {
        if (remove && !before.includes(block))
          throw Error("Preserving custom TOML in " + path);
        after = remove
          ? before.replace(block, "")
          : before + (before && !before.endsWith("\n") ? "\n" : "") + block;
        const expected = structuredClone(data) as Record<
          string,
          Record<string, unknown>
        >;
        if (remove) {
          delete expected[key].guardian;
          if (
            !Object.keys(expected[key]).length &&
            !Object.hasOwn(Bun.TOML.parse(after), key)
          )
            delete expected[key];
        } else (expected[key] ??= {}).guardian = entry;
        if (!isDeepStrictEqual(Bun.TOML.parse(after), expected))
          throw Error("Cannot safely modify " + path);
      } else {
        if (remove) delete servers.guardian;
        else servers.guardian = entry;
        data[key] = servers;
        after = JSON.stringify(data, null, 2) + "\n";
      }
      return {
        path,
        changed: true,
        apply() {
          mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
          const temp = path + "." + crypto.randomUUID();
          writeFileSync(temp, after, { flag: "wx", mode: 0o600 });
          try {
            if (stat ? readFileSync(path, "utf8") !== before : existsSync(path))
              throw Error("Configuration changed: " + path);
            renameSync(temp, path);
          } finally {
            if (existsSync(temp)) unlinkSync(temp);
          }
        },
      };
    },
  };
}
export function configure(c: Context, args: string[], remove: boolean) {
  const project = args.includes("--project"),
    dry = args.includes("--dry-run");
  const rest = args.filter((x) => x !== "--project" && x !== "--dry-run");
  const target = rest[1];
  if (
    rest.length &&
    (rest.length !== 2 ||
      rest[0] !== "--client" ||
      (target !== "all" && !clients.some((x) => x === target)))
  )
    throw Error("Expected --client codex|claude|opencode|all");
  const selected = clients.filter((name) =>
    target
      ? target === "all" || name === target
      : c.which(name) || existsSync(config(c, name, project)),
  );
  if (!selected.length) throw Error("No clients detected. Specify --client.");
  const plans = selected.map((name) => {
    if (!remove) {
      const other = inspect(c, name, !project);
      if (other.present || other.conflict)
        throw Error("Guardian is already registered in " + other.path);
    }
    return inspect(c, name, project).plan(remove);
  });
  if (!dry) for (const plan of plans) plan.apply?.();
  return {
    dryRun: dry,
    action: remove ? "remove" : "setup",
    clients: plans.map(({ path, changed }) => ({ path, changed })),
  };
}
export function doctor(c: Context) {
  const types = join(c.root, "node_modules/typescript/package.json");
  const checks = {
    bun: !!c.which("bun"),
    guardian: !!c.which("guardian"),
    tsconfig: existsSync(join(c.root, "tsconfig.json")),
    typescript:
      existsSync(types) &&
      JSON.parse(readFileSync(types, "utf8")).version?.startsWith("7."),
    oxlint: existsSync(join(c.root, "node_modules/.bin/oxlint")),
    providers: c.env.GUARDIAN_TYPES !== "off" && c.env.GUARDIAN_LINT !== "off",
  };
  const registrations = clients.map((client) => {
    const local = inspect(c, client, true),
      global = inspect(c, client, false);
    return {
      client,
      installed: !!c.which(client),
      project: local.present,
      global: global.present,
      conflict:
        local.conflict || global.conflict || (local.present && global.present),
    };
  });
  return {
    ok:
      Object.values(checks).every(Boolean) &&
      !registrations.some((x) => x.conflict),
    checks,
    registrations,
  };
}
