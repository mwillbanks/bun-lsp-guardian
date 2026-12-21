import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import type { Context } from "./config";
import { version } from "../../package.json";
export const guardianImage = "ghcr.io/mwillbanks/bun-lsp-guardian:" + version;
function docker(args: string[]) {
  const r = Bun.spawnSync(["docker", "mcp", "profile", ...args], {
    timeout: 60000,
  });
  if (!r.success)
    throw Error(
      r.stderr.toString().trim() || "Docker MCP profile command failed",
    );
  return r.stdout.toString();
}
export function dockerProfiles(run = docker): string[] {
  const rows: { id: string }[] = JSON.parse(run(["ls", "--format", "json"]));
  return rows
    .map((x) => x.id)
    .filter((id) => typeof id === "string" && /^\w[\w.-]*$/.test(id));
}
export function dockerProfile(c: Context, args: string[], run = docker) {
  const dryRun = args.includes("--dry-run");
  const [action, p, profile, i, override, ...rest] = args.filter(
    (x) => x !== "--dry-run",
  );
  const image = i === undefined ? guardianImage : override;
  if (
    !["setup", "remove"].includes(action) ||
    p !== "--profile" ||
    !profile ||
    !/^\w[\w.-]*$/.test(profile) ||
    (i !== undefined && i !== "--image") ||
    !image ||
    !/^\w[\w./:@-]*$/.test(image) ||
    rest.length ||
    c.root.includes(":") ||
    c.root === "/" ||
    c.root === c.home
  )
    throw Error(
      "Use docker setup|remove --profile ID [--image IMAGE] in a project directory",
    );
  const volume = c.root + ":/workspace:ro";
  const definition = {
    name: "guardian",
    title: "Guardian",
    type: "server",
    image,
    volumes: [volume],
    longLived: true,
  };
  const servers = JSON.parse(run(["show", profile, "--format", "json"]))
    .servers as { snapshot?: { server?: typeof definition } }[];
  const matches = servers
    .map((s) => s.snapshot?.server)
    .filter((s) => s?.name === "guardian");
  const [current] = matches;
  if (
    matches.length > 1 ||
    (current && !isDeepStrictEqual(current, definition))
  )
    throw Error("Conflicting Guardian profile entry");
  const changed = !!current !== (action === "setup");
  if (changed && !dryRun) {
    if (action === "remove") run(["server", "remove", profile, "guardian"]);
    else {
      const dir = join(c.home, ".docker/mcp/catalogs");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, "guardian-" + crypto.randomUUID() + ".json");
      writeFileSync(path, JSON.stringify(definition), {
        flag: "wx",
        mode: 0o600,
      });
      try {
        run(["server", "add", profile, "--server", "file://" + path]);
      } finally {
        unlinkSync(path);
      }
    }
  }
  return { action, dryRun, profile, image, volume, changed };
}
