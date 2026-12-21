import {
  accessSync,
  closeSync,
  constants,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import { basename, resolve } from "node:path";
import { record } from "../mcp/protocol";
import type { Context } from "./config";

export function statIfPresent(path: string) {
  try {
    return statSync(path);
  } catch (error) {
    if (record(error) && (error.code === "ENOENT" || error.code === "ENOTDIR"))
      return undefined;
    throw error;
  }
}

export function hasExecuteAccess(path: string) {
  if (process.platform === "win32") return true;
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch (error) {
    if (record(error) && (error.code === "EACCES" || error.code === "EPERM"))
      return false;
    throw error;
  }
}

function issue(state: string, reason: string) {
  return { state, reason };
}

function interpreter(path: string) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(256);
    const size = readSync(fd, buf, 0, buf.length, 0);
    if (buf[0] !== 35 || buf[1] !== 33) return;
    const line = buf.toString("utf8", 2, size).split("\n", 1)[0].trimStart();
    const [program, ...args] = line.split(/[ \t]+/);
    return {
      program,
      envCommand:
        basename(program) === "env"
          ? args[0] === "-S"
            ? args[1]
            : args[0]
          : undefined,
    };
  } finally {
    closeSync(fd);
  }
}

function launchArgv(entry: Record<string, unknown>, opencode: boolean) {
  const argv = opencode
    ? entry.command
    : [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])];
  if (
    !Array.isArray(argv) ||
    !argv[0] ||
    !argv.every((arg): arg is string => typeof arg === "string") ||
    (!opencode && entry.args !== undefined && !Array.isArray(entry.args))
  )
    return undefined;
  return argv;
}

function programName(command: string) {
  return command
    .split(/[/\\]/)
    .at(-1)
    ?.replace(/\.(?:exe|cmd)$/, "");
}

function isBridgeSource(source: string | undefined) {
  return source !== undefined && /(?:^|[/\\])mcp-lsp-bridge\.ts$/.test(source);
}

function isGuardianPackage(name: string | undefined) {
  return (
    name !== undefined &&
    /^@mwillbanks\/bun-lsp-guardian(?:@[^/\s]+)?$/.test(name)
  );
}

export function isGuardianLaunch(entry: unknown, opencode: boolean) {
  if (!record(entry) || entry.url !== undefined || entry.type === "remote")
    return false;
  const argv = launchArgv(entry, opencode);
  if (!argv) return false;

  let i = 0;
  if (programName(argv[i]) === "env") {
    i++;
    if (argv[i] === "--") i++;
    while (/^[A-Za-z_]\w*=/.test(argv[i] ?? "")) i++;
  }
  const command = argv[i];
  if (!command) return false;
  const program = programName(command);
  if (
    program === "guardian" ||
    program === "mcp-lsp-bridge" ||
    isBridgeSource(command)
  )
    return true;

  i++;
  if (program === "bun" && argv[i] !== "x") {
    if (argv[i] === "run") i++;
    return isBridgeSource(argv[i]);
  }
  if (program === "bun" && argv[i] === "x") i++;
  else if (program === "npm" && argv[i] === "exec") i++;
  else if (program !== "bunx" && program !== "npx") return false;
  const packages: string[] = [];
  while (true) {
    const option = argv[i];
    if (option === "--package") {
      const packageName = argv[i + 1];
      if (packageName === undefined) return false;
      packages.push(packageName);
      i += 2;
    } else if (option?.startsWith("--package=")) {
      packages.push(option.slice("--package=".length));
      i++;
    } else if (option === "-y" || option === "--yes" || option === "--bun") {
      i++;
    } else break;
  }
  if (argv[i] === "--") i++;
  return packages.length
    ? packages.some(isGuardianPackage) && argv[i] === "guardian"
    : isGuardianPackage(argv[i]);
}

// Inspect paths without running commands from client configuration.
export function inspectLaunch(c: Context, entry: unknown, opencode: boolean) {
  if (!record(entry))
    return issue("malformed", "Use a Guardian stdio server object.");
  if (entry.enabled === false || entry.disabled === true)
    return issue("disabled", "Enable Guardian in the client configuration.");
  if (entry.url !== undefined || entry.type === "remote")
    return issue("unsupported", "Guardian requires a local stdio command.");

  const argv = launchArgv(entry, opencode);
  if (
    !argv ||
    (entry.cwd !== undefined && (typeof entry.cwd !== "string" || !entry.cwd))
  )
    return issue(
      "malformed",
      "Set a command, string arguments and a valid working directory.",
    );

  const cwd = resolve(c.root, typeof entry.cwd === "string" ? entry.cwd : ".");
  if (!statIfPresent(cwd)?.isDirectory())
    return issue(
      "missing-cwd",
      "Set the client working directory to an existing project: " + cwd,
    );

  const env = opencode ? entry.environment : entry.env;
  const path =
    record(env) && typeof env.PATH === "string" ? env.PATH : c.env.PATH;
  const options = { cwd, PATH: path };
  const [command, ...args] = argv;
  const executable = c.which(command, options);
  const candidate = executable ?? command;
  const file = /[/\\]/.test(candidate) ? resolve(cwd, candidate) : undefined;
  const isFile = file && statIfPresent(file)?.isFile();
  if (file && isFile && !hasExecuteAccess(file))
    return issue(
      "not-executable",
      "Use a Guardian binary or script with execute permission.",
    );
  if (!executable || (file && !isFile))
    return issue(
      "missing-executable",
      "Install Guardian and use an executable on the client PATH or an absolute command path.",
    );

  const source = /^bun(?:\.exe)?$/.test(basename(executable))
    ? args.find((arg) => /(?:^|[/\\])mcp-lsp-bridge\.ts$/.test(arg))
    : undefined;
  if (source && !statIfPresent(resolve(cwd, source))?.isFile())
    return issue(
      "missing-source",
      "Update the source entrypoint to the current Guardian checkout.",
    );

  // Windows does not launch executable scripts through POSIX shebangs.
  if (process.platform !== "win32" && file) {
    const script = interpreter(file);
    if (
      script &&
      (!script.program ||
        !c.which(script.program, options) ||
        (script.envCommand !== undefined &&
          !c.which(script.envCommand, options)))
    )
      return issue(
        "missing-interpreter",
        "Install the script interpreter on the client PATH or use a native Guardian executable.",
      );
  }
  return {
    state: "ready",
    kind:
      source || /(?:^|[/\\])mcp-lsp-bridge\.ts$/.test(command)
        ? "source"
        : "command",
  };
}
