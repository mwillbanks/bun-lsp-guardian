import { dirname, join, resolve } from "node:path";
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
import { record, type Fields } from "../mcp/protocol";
import {
  clientBoundary,
  clients,
  config,
  detect,
  hasFileInstaller,
  unsupported,
  type Client,
} from "./catalog";
import {
  modify,
  applyEdits,
  parse,
  parseTree,
  findNodeAtLocation,
  type Node,
  type ParseError,
} from "jsonc-parser";
import { supportedBun } from "../runtime";
import {
  hasExecuteAccess,
  inspectLaunch,
  isGuardianLaunch,
  statIfPresent,
} from "./launch";
type Choice = "skip" | "migrate" | "replace";
export type Context = {
  decide?: (client: string, path: string, options: Choice[]) => Choice;
  home: string;
  root: string;
  env: NodeJS.ProcessEnv;
  which: (
    name: string,
    options?: { cwd?: string; PATH?: string },
  ) => string | null;
};
const env = { GUARDIAN_SHARED: "1" };
const block =
  '[mcp_servers.guardian]\ncommand = "guardian"\nenv = { GUARDIAN_SHARED = "1" }\n';
function assertUniqueKeys(node: Node | undefined, path: string, deep = false) {
  if (node?.type === "object") {
    const names = node.children?.map((prop) => prop.children?.[0]?.value) ?? [];
    if (new Set(names).size !== names.length)
      throw Error("Duplicate configuration keys: " + path);
  }
  if (deep)
    for (const child of node?.children ?? [])
      assertUniqueKeys(child, path, true);
}

function readConfig(path: string, client: Client) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile())
    throw Error("Not a regular configuration file: " + path);
  const before = stat ? readFileSync(path, "utf8") : "";
  const toml = client.style === "toml";
  const errors: ParseError[] = [];
  let data: unknown = {};
  try {
    if (toml) data = Bun.TOML.parse(before);
    else if (stat) data = parse(before, errors, { allowTrailingComma: true });
  } catch {
    throw Error("Invalid configuration syntax: " + path);
  }
  const key = client.root ?? "mcpServers";
  if (
    errors.length ||
    !record(data) ||
    (Object.hasOwn(data, key) && !record(data[key]))
  )
    throw Error("Invalid configuration: " + path);

  const section = (data[key] ?? {}) as Fields;
  const nested = client.id === "opencode" && Object.hasOwn(section, "servers");
  const servers = nested ? section.servers : section;
  if (!record(servers)) throw Error("Invalid servers: " + path);
  if (!toml && stat) {
    const tree = parseTree(before, [], { allowTrailingComma: true });
    if (tree) {
      for (const scope of [[], [key], ...(nested ? [[key, "servers"]] : [])])
        assertUniqueKeys(findNodeAtLocation(tree, scope), path);
      const registration = nested
        ? [key, "servers", "guardian"]
        : [key, "guardian"];
      assertUniqueKeys(findNodeAtLocation(tree, registration), path, true);
    }
    if (nested && registered(section, true))
      throw Error("Conflicting Guardian registrations: " + path);
  }
  return { path, stat, before, toml, data, key, section, nested, servers };
}

function aliasNames(servers: Fields, opencode: boolean) {
  return Object.keys(servers).filter(
    (name) => name !== "guardian" && isGuardianLaunch(servers[name], opencode),
  );
}

function registered(servers: Fields, opencode: boolean) {
  return (
    Object.hasOwn(servers, "guardian") ||
    aliasNames(servers, opencode).length > 0
  );
}

function inspect(c: Context, client: Client, base: string) {
  const opencode = client.id === "opencode";
  const jsonc = opencode && lstatSync(base + "c", { throwIfNoEntry: false });
  let file = readConfig(jsonc ? base + "c" : base, client);
  let duplicate = false;
  if (jsonc && lstatSync(base, { throwIfNoEntry: false })) {
    const json = readConfig(base, client);
    if (registered(json.servers, opencode)) {
      duplicate = registered(file.servers, opencode);
      if (!duplicate) file = json;
    }
  }
  const { path, stat, before, toml, data, key, section, nested, servers } =
    file;
  const entry = opencode
    ? { type: "local", command: ["guardian"], environment: env, enabled: true }
    : toml
      ? { command: "guardian", env }
      : {
          command: "guardian",
          args: [],
          env,
          ...(client.style === "vscode" ? { type: "stdio" } : {}),
        };
  const aliases = aliasNames(servers, opencode);
  const present = Object.hasOwn(servers, "guardian");
  const current = servers.guardian;
  const existing = record(current) ? current.command : undefined;
  const executable =
    Array.isArray(existing) && existing.length === 1 ? existing[0] : existing;
  const envKey = opencode ? "environment" : "env";
  const fields = record(current) ? current : {};
  const extra = fields[envKey];
  const compatible =
    typeof executable === "string" &&
    (opencode ? Array.isArray(existing) : typeof existing === "string") &&
    (fields.args === undefined || isDeepStrictEqual(fields.args, [])) &&
    (fields.type === undefined ||
      fields.type === (opencode ? "local" : "stdio")) &&
    fields.url === undefined &&
    fields.enabled !== false &&
    fields.disabled !== true &&
    (extra === undefined || record(extra));
  const sameCommand =
    executable === "guardian" ||
    (typeof executable === "string" && executable === c.which("guardian"));
  const equivalent =
    compatible &&
    sameCommand &&
    record(extra) &&
    extra.GUARDIAN_SHARED === "1" &&
    (!opencode || fields.type === "local") &&
    (client.style !== "vscode" || fields.type === "stdio");
  const canMigrate =
    compatible &&
    (sameCommand || /(?:^|[/\\])guardian(?:\.exe)?$/.test(String(executable)));
  const conflict = duplicate || (present && !equivalent) || aliases.length > 0;
  const options: Choice[] = canMigrate
    ? ["skip", "migrate", "replace"]
    : ["skip", "replace"];
  return {
    path,
    present,
    conflict,
    options,
    aliases,
    duplicate,
    launch: () => inspectLaunch(c, current, opencode),
    plan(remove: boolean, choice: Choice = "skip") {
      if (aliases.length || (remove && conflict))
        throw Error("Resolve conflicting Guardian registration in " + path);
      if (present === !remove && (!conflict || choice === "skip"))
        return { path, changed: false };
      const desired =
        choice === "migrate"
          ? {
              ...fields,
              ...entry,
              ...(sameCommand ? { command: existing } : {}),
              [envKey]: { ...(record(extra) ? extra : {}), ...env },
            }
          : entry;
      if (remove && !isDeepStrictEqual(current, entry))
        throw Error("Preserving custom registration in " + path);
      let after: string;
      if (toml) {
        if (remove && !before.includes(block))
          throw Error("Preserving custom TOML in " + path);
        if (present && !remove) {
          const table =
            /^\s*\[mcp_servers\.guardian(?:\.[^\]]+)?\]\s*(?:#.*)?$/;
          let dropping = false;
          const retained = before
            .split("\n")
            .filter((line) => {
              if (/^\s*\[/.test(line)) dropping = table.test(line);
              return !dropping;
            })
            .join("\n");
          after =
            retained +
            "\n" +
            (choice === "replace"
              ? block
              : Bun.TOML.stringify({ [key]: { guardian: desired } }) + "\n");
        } else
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
        } else (expected[key] ??= {}).guardian = desired;
        if (!isDeepStrictEqual(Bun.TOML.parse(after), expected))
          throw Error("Cannot safely modify " + path);
      } else {
        const keys = nested ? [key, "servers", "guardian"] : [key, "guardian"];
        const source = before || "{}";
        after = applyEdits(
          source,
          modify(source, keys, remove ? undefined : desired, {
            formattingOptions: { insertSpaces: true, tabSize: 2 },
          }),
        );
        if (!before) after += "\n";
        if (remove) delete servers.guardian;
        else servers.guardian = desired;
        data[key] = section;
        if (!isDeepStrictEqual(Bun.JSONC.parse(after), data))
          throw Error("Cannot safely modify " + path);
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
  const at = rest.indexOf("--existing");
  const policy = at < 0 ? undefined : rest.splice(at, 2)[1];
  if (
    at >= 0 &&
    (remove || !policy || !["skip", "replace", "migrate"].includes(policy))
  )
    throw Error("Expected --existing skip|migrate|replace");
  const ids = new Set<string>();
  for (let i = 0; i < rest.length; i += 2) {
    if (rest[i] !== "--client" || !rest[i + 1])
      throw Error("Expected --client ID[,ID]");
    for (const id of rest[i + 1].split(",")) {
      const client = clients.find(
        (x) => x.id === id || x.aliases?.includes(id),
      );
      if (id === "all") ids.add(id);
      else if (client) ids.add(client.id);
      else throw Error("Unknown client " + id + ". See guardian clients.");
    }
  }
  if (policy && !ids.size) throw Error("--existing requires --client");
  if (ids.has("all") && ids.size !== 1)
    throw Error("Select all or individual clients");

  const automatic = !ids.size || ids.has("all");
  const pending = new Map<string, ReturnType<typeof inspect>>();
  const plans = clients.flatMap((client) => {
    if (!ids.has(client.id) && (!automatic || !hasFileInstaller(client)))
      return [];
    const result = clientBoundary(client, (step) => {
      const path = step("resolve", () => config(c, client, project));
      if (!path)
        return automatic
          ? undefined
          : {
              status: "unsupported",
              stage: "resolve",
              reason: unsupported(client),
            };
      if (automatic && !step("detect", () => detect(c, client))) return;
      const target = step("inspect", () => inspect(c, client, path), path);
      const status = (status: string, reason?: string) => ({
        status,
        path: target.path,
        reason,
      });
      if (target.duplicate)
        return status(
          "duplicate",
          "Resolve Guardian in both JSON and JSONC before continuing.",
        );
      if (target.aliases.length)
        return status(
          "alias",
          "Review the Guardian registration under another name.",
        );
      if (!remove) {
        const otherPath = step("resolve", () => config(c, client, !project));
        const other = otherPath
          ? step("inspect", () => inspect(c, client, otherPath), otherPath)
          : undefined;
        if (other?.present || other?.conflict) {
          if (target.present)
            return status(
              "duplicate",
              "Remove the duplicate Guardian registration from one scope.",
            );
          return { path: other.path, status: "other-scope" };
        }
        if (target.present) {
          if (target.conflict) pending.set(client.id, target);
          return status(target.conflict ? "conflict" : "matched");
        }
      }
      const plan = step("plan", () => target.plan(remove), target.path);
      if (!dry) step("apply", () => plan.apply?.(), target.path);
      return {
        path: plan.path,
        changed: plan.changed,
        status: remove ? (plan.changed ? "remove" : "absent") : "install",
      };
    });
    return result
      ? [
          {
            client: client.id,
            path: undefined as string | undefined,
            changed: false,
            ...result,
          },
        ]
      : [];
  });
  if (!plans.length) throw Error("No clients detected. Specify --client.");

  // Apply uncontested installations before asking about conflicts.
  const results = plans.map((row) => {
    const target = pending.get(row.client);
    if (!target) return row;
    const client = clients.find((item) => item.id === row.client)!;
    const result = clientBoundary(client, (step) => {
      const choice = step(
        "decide",
        () =>
          policy ??
          (!dry
            ? c.decide?.(row.client, target.path, target.options)
            : undefined) ??
          "skip",
        target.path,
      );
      const actual =
        target.options.find((option) => option === choice) ?? "skip";
      if (actual !== "skip") {
        const plan = step(
          "plan",
          () => target.plan(false, actual),
          target.path,
        );
        if (!dry) step("apply", () => plan.apply?.(), target.path);
      }
      return {
        changed: actual !== "skip",
        status: dry && !policy ? "conflict" : actual,
        options: target.options,
      };
    });
    return { ...row, ...result };
  });
  return {
    dryRun: dry,
    action: remove ? "remove" : "setup",
    ok: !results.some((row) =>
      ["error", "unsupported", "duplicate", "alias"].includes(row.status),
    ),
    clients: results,
  };
}
function provider(enabled: boolean, path: string, validate: () => boolean) {
  if (!enabled)
    return {
      state: "disabled",
      reason: "Enable the provider to verify this project.",
    };
  try {
    const stat = statIfPresent(path);
    if (!stat)
      return {
        state: "missing",
        reason: "Install the required provider at " + path,
      };
    if (stat.isFile() && validate()) return { state: "ready" };
  } catch {
    // Do not echo JSON parse errors which can include arbitrary file contents.
  }
  return {
    state: "malformed",
    reason: "Repair the provider installation at " + path,
  };
}

function available(c: Context, name: string) {
  try {
    return !!c.which(name);
  } catch {
    return false;
  }
}

export function doctor(c: Context) {
  const tools = resolve(c.root, c.env.GUARDIAN_TOOL_ROOT || ".");
  const types = join(tools, "node_modules/typescript/package.json");
  let lint: string | null = null;
  try {
    lint = c.which("bun");
  } catch {
    // Report a missing runtime without hiding other provider checks.
  }
  const providers = {
    types: provider(c.env.GUARDIAN_TYPES !== "off", types, () => {
      const manifest: unknown = JSON.parse(readFileSync(types, "utf8"));
      return (
        record(manifest) &&
        typeof manifest.version === "string" &&
        manifest.version.startsWith("7.")
      );
    }),
    lint: provider(c.env.GUARDIAN_LINT !== "off", lint ?? "bun", () => {
      if (!lint || !hasExecuteAccess(lint)) return false;
      const probe = Bun.spawnSync([lint, "--version"], {
        cwd: c.root,
        stdin: "ignore",
        timeout: 3000,
        maxBuffer: 4096,
      });
      return probe.success && supportedBun(probe.stdout.toString().trim());
    }),
  };
  const checks = {
    bun: available(c, "bun"),
    guardian: available(c, "guardian"),
    tsconfig: existsSync(join(c.root, "tsconfig.json")),
    typescript: providers.types.state === "ready",
    bunLint: providers.lint.state === "ready",
    providers: c.env.GUARDIAN_TYPES !== "off" && c.env.GUARDIAN_LINT !== "off",
  };
  const registrations = clients.filter(hasFileInstaller).flatMap((client) => {
    const detected = clientBoundary(client, (step) => ({
      detected: step("detect", () => detect(c, client)),
      installed: step(
        "detect",
        () => !!client.bins?.some((bin) => c.which(bin)),
      ),
    }));
    if ("status" in detected)
      return [
        {
          installed: false,
          project: false,
          global: false,
          conflict: true,
          ...detected,
        },
      ];
    if (!detected.detected) return [];
    const scope = (project: boolean) =>
      clientBoundary(client, (step) => {
        const path = step("resolve", () => config(c, client, project));
        return {
          target: path
            ? step("inspect", () => inspect(c, client, path), path)
            : undefined,
        };
      });
    const localResult = scope(true);
    const globalResult = scope(false);
    const local = "target" in localResult ? localResult.target : undefined;
    const global = "target" in globalResult ? globalResult.target : undefined;
    const active = local?.present
      ? local
      : global?.present
        ? global
        : undefined;
    const launch = active
      ? clientBoundary(client, (step) => ({
          launch: {
            scope: local?.present ? "project" : "global",
            path: active.path,
            ...step("inspect", active.launch, active.path),
          },
        }))
      : undefined;
    const errors = [localResult, globalResult, launch].flatMap((row) =>
      row && "status" in row ? [row] : [],
    );
    return [
      {
        ...errors[0],
        client: client.id,
        installed: detected.installed,
        project: !!local?.present,
        global: !!global?.present,
        conflict: !!(
          errors.length ||
          local?.conflict ||
          global?.conflict ||
          (local?.present && global?.present)
        ),
        ...(errors.length ? { errors } : {}),
        ...(launch && "launch" in launch ? launch : {}),
      },
    ];
  });
  return {
    ok:
      Object.values(checks).every(Boolean) &&
      !registrations.some(
        (row) =>
          row.conflict || ("launch" in row && row.launch?.state !== "ready"),
      ),
    checks,
    providers,
    registrations,
  };
}
