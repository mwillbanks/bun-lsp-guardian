import { expect, test } from "bun:test";
import { compilation } from "../../packages/guardian/build-profile";

test("bytecode remains the release and trimmed AOT has a different name", () => {
  const host = "bun-linux-x64";
  const release = compilation([], host);
  const candidate = compilation(["--profile", "aot", "--target", host], host);
  expect(release.name).toBe("mcp-lsp-bridge");
  expect(candidate.name).toBe("mcp-lsp-bridge-aot");
  expect(release.args.slice(0, 4)).toEqual([
    "compile",
    "--no-aot",
    "--target=" + host,
    "--bytecode",
  ]);
  expect(candidate.args.slice(0, 4)).toEqual([
    "compile",
    "--aot",
    "--trim",
    "--target=" + host,
  ]);
  for (const { args, name } of [release, candidate]) {
    expect(args).toContain("--format=esm");
    expect(args).toContain("--minify");
    expect(args).toContain("--sourcemap=inline");
    expect(args).toContain("--no-compile-autoload-dotenv");
    expect(args).toContain("--no-compile-autoload-bunfig");
    expect(args).toContain("--compile-autoload-package-json");
    expect(args).not.toContain("--aot-allow-code-from-disk");
    expect(args.slice(-4)).toEqual([
      "--define",
      "GUARDIAN_COMPILED=true",
      "--outfile=bin/" + name,
      "packages/guardian/mcp-lsp-bridge.ts",
    ]);
  }
});

test("unsupported, duplicate and conflicting build options fail before launch", () => {
  for (const flags of [
    ["--target", "bun-linux-musl-x64"],
    ["--target"],
    ["--profile", "wasm"],
    ["--profile", "aot", "--bytecode"],
    ["--profile", "bytecode", "--profile", "aot"],
    ["--outdir", "--trim"],
    ["--aot-allow-code-from-disk"],
  ]) {
    expect(() => compilation(flags, "bun-linux-arm64")).toThrow();
  }
});
