import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Use only shell builtins. The child PATH contains nothing from the host.
const docker = `#!/bin/sh
case "$*" in
  "mcp version") exit "$PLUGIN_STATUS" ;;
  "mcp profile show dev --format json")
    if [ -s profile ]; then
      IFS= read -r definition < profile
      printf '{"servers":[{"snapshot":{"server":%s}}]}' "$definition"
    else
      printf '{"servers":[]}'
    fi ;;
  "mcp profile server add dev --server file://"*)
    IFS= read -r definition < "\${7#file://}"
    printf '%s\\n' "$definition" > profile ;;
  "mcp profile server remove dev guardian") : > profile ;;
  *) exit 2 ;;
esac
`;

test("CLI distinguishes missing and broken Docker MCP and manages a profile", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "guardian-docker-")));
  const cwd = join(home, "project");
  const bridge = join(
    import.meta.dir,
    "../../packages/guardian/mcp-lsp-bridge.ts",
  );
  function cli(args: string[], pluginStatus = "0") {
    const result = Bun.spawnSync([process.execPath, bridge, ...args], {
      cwd,
      env: { HOME: home, PATH: home, PLUGIN_STATUS: pluginStatus },
      timeout: 5000,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return JSON.parse(result.stdout.toString());
  }
  function discover(status?: string) {
    return cli(["clients"], status).clients.find(
      (row: { id: string }) => row.id === "docker",
    );
  }
  try {
    mkdirSync(cwd);
    const absent = discover();
    expect(absent.detected).toBe(false);
    expect(absent.stage).toBeUndefined();
    writeFileSync(join(home, "docker"), docker, { mode: 0o700 });
    expect(discover("1")).toMatchObject({
      detected: false,
      stage: "detect",
      reason: expect.stringContaining("MCP plugin"),
    });
    expect(discover()).toMatchObject({ detected: true, mode: "profile" });
    const profile = join(cwd, "profile");
    expect(cli(["docker", "setup", "--profile", "dev"]).changed).toBe(true);
    expect(JSON.parse(readFileSync(profile, "utf8"))).toMatchObject({
      name: "guardian",
      volumes: [cwd + ":/workspace:ro"],
    });
    expect(cli(["docker", "remove", "--profile", "dev"]).changed).toBe(true);
    expect(readFileSync(profile, "utf8")).toBe("");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
