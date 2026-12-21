import { join } from "node:path";

const targets = new Set([
  "bun-linux-x64",
  "bun-linux-arm64",
  "bun-darwin-x64",
  "bun-darwin-arm64",
]);

export function compilation(
  argv: string[],
  host = "bun-" + process.platform + "-" + process.arch,
) {
  const options = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const [key, inline] = argv[i].split(/=(.*)/s);
    const value = inline ?? argv[++i];
    if (
      !["--outdir", "--target", "--profile"].includes(key) ||
      options.has(key) ||
      !value?.trim() ||
      value.startsWith("-")
    )
      throw Error("Invalid or conflicting build option: " + key);
    options.set(key, value);
  }
  const target = options.get("--target") ?? host;
  if (!targets.has(target)) throw Error("Unsupported Bun target: " + target);
  const profile = options.get("--profile") ?? "bytecode";
  if (
    profile !== "bytecode" &&
    profile !== "aot" &&
    profile !== "aot-untrimmed"
  )
    throw Error("Unsupported build profile: " + profile);
  const name = "mcp-lsp-bridge" + (profile === "bytecode" ? "" : "-" + profile);
  const outfile = join(options.get("--outdir") ?? "bin", name);
  const args = [
    "compile",
    ...(profile === "bytecode"
      ? ["--no-aot", "--target=" + target, "--bytecode"]
      : [
          "--aot",
          ...(profile === "aot" ? ["--trim"] : []),
          "--target=" + target,
        ]),
    "--format=esm",
    "--minify",
    "--sourcemap=inline",
    // The consumer's TS 7.0.2 uses private package imports. Guardian itself
    // should not preload workspace scripts or implicitly enable telemetry.
    "--compile-autoload-package-json",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    "--define",
    "GUARDIAN_COMPILED=true",
    "--outfile=" + outfile,
    "packages/guardian/mcp-lsp-bridge.ts",
  ];
  return { args, name, profile, target, outfile };
}
