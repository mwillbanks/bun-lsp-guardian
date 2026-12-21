import catalog from "./clients.toml";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { statIfPresent } from "./launch";
import type { Context } from "./config";

type Spec = {
  name: string;
  transports: string[];
  aliases?: string[];
  bins?: string[];
  style?: string;
  root?: string;
  docs?: string;
  project?: string;
  global?: string;
  mac?: string;
  linux?: string;
  windows?: string;
  location?: string;
  app?: string;
  format?: string;
  hosted?: boolean;
};
export const clients = Object.entries(catalog as Record<string, Spec>).map(
  ([id, s]) => ({ ...s, id }),
);
export type Client = (typeof clients)[number];
type Stage = "detect" | "resolve" | "inspect" | "plan" | "apply" | "decide";
type ClientStep = <T>(stage: Stage, run: () => T, path?: string) => T;

export function clientBoundary<T>(
  client: Client,
  action: (step: ClientStep) => T,
) {
  let stage: Stage = "resolve";
  let path: string | undefined;
  try {
    return action((next, run, target) => {
      stage = next;
      path = target;
      return run();
    });
  } catch (error) {
    return {
      client: client.id,
      stage,
      path,
      status: "error" as const,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export function unsupported(client: Client) {
  if (client.hosted)
    return "This host runs MCP in its hosted workspace, not on this computer. Guardian only installs local stdio.";
  if (!client.transports.includes("stdio"))
    return "This host needs a hosted HTTPS MCP endpoint. Guardian only installs local stdio.";
  if (client.id === "docker")
    return "Use guardian docker setup --profile ID for Docker MCP Toolkit.";
  return "No safe file installer for this scope. See guardian clients for manual setup.";
}

export function hasFileInstaller(client: Client) {
  return (
    !client.hosted &&
    client.transports.includes("stdio") &&
    !!(
      client.project ||
      client.global ||
      client.mac ||
      client.linux ||
      client.windows
    )
  );
}
export function config(c: Context, client: Client, project: boolean) {
  if (project) return client.project && join(c.root, client.project);
  if (client.id === "codex-cli" && c.env.CODEX_HOME)
    return join(c.env.CODEX_HOME, "config.toml");
  if (client.id === "opencode" && c.env.XDG_CONFIG_HOME)
    return join(c.env.XDG_CONFIG_HOME, "opencode", "opencode.json");
  const path =
    client.global ??
    client[
      process.platform === "darwin"
        ? "mac"
        : process.platform === "win32"
          ? "windows"
          : "linux"
    ];
  return path
    ?.replace(/^~|^%USERPROFILE%/, () => c.home)
    .replace(
      /^%APPDATA%/,
      () => c.env.APPDATA || join(c.home, "AppData", "Roaming"),
    );
}
export function detect(c: Context, client: Client) {
  if (client.id === "docker") {
    const executable = c.which("docker");
    if (!executable) return false;
    const result = Bun.spawnSync([executable, "mcp", "version"], {
      timeout: 3000,
    });
    if (!result.success)
      throw Error(
        "Cannot detect Docker MCP Toolkit. Check Docker Desktop and the MCP plugin.",
      );
    return true;
  }
  return (
    (process.platform === "darwin" &&
      !!client.app &&
      existsSync(join("/Applications", client.app + ".app")) &&
      c.home === c.env.HOME) ||
    !!client.bins?.some((bin) => c.which(bin)) ||
    [true, false].some((scope) => {
      const p = config(c, client, scope);
      return (
        !!p &&
        (!!statIfPresent(p) ||
          (client.id === "opencode" && !!statIfPresent(p + "c")))
      );
    })
  );
}
export function listClients(c: Context) {
  return clients.map((client) => {
    const { id, name, aliases, transports, docs, location } = client;
    const entry = { id, name, aliases, transports, docs, location };
    const result = clientBoundary(client, (step) => {
      const { global, project } = step("resolve", () => {
        const global = config(c, client, false);
        const project = config(c, client, true);
        const preferJsonc = (path: string | undefined) =>
          path && id === "opencode" && statIfPresent(path + "c")
            ? path + "c"
            : path;
        return { global: preferJsonc(global), project: preferJsonc(project) };
      });
      const mode =
        id === "docker"
          ? "profile"
          : global || project
            ? "file"
            : client.hosted
              ? "hosted"
              : transports.includes("stdio")
                ? "manual"
                : "remote-only";
      return {
        global,
        project,
        format: client.format ?? (global || project ? "json" : undefined),
        root: client.root ?? (global || project ? "mcpServers" : undefined),
        mode,
        detected: step("detect", () => detect(c, client)),
        reason:
          mode === "remote-only" || mode === "hosted" || mode === "manual"
            ? unsupported(client)
            : undefined,
      };
    });
    return "status" in result
      ? {
          ...entry,
          global: undefined,
          project: undefined,
          detected: false,
          mode: "unknown",
          ...result,
        }
      : { ...entry, ...result };
  });
}
