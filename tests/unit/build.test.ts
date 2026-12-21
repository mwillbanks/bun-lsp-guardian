import { expect, test } from "bun:test";
import { compilation } from "../../packages/guardian/build-profile";

test("bytecode remains the release and trimmed AOT has a different name", () => {
  const host = "bun-linux-x64";
  const release = compilation([], host);
  const candidate = compilation(["--profile", "aot", "--target", host], host);
  expect(release.name).toBe("mcp-lsp-bridge");
  expect(candidate.name).toBe("mcp-lsp-bridge-aot");
  expect(release.args).toContain("--no-aot");
  expect(release.args).toContain("--bytecode");
  expect(release.args).not.toContain("--aot");
  expect(release.args).not.toContain("--trim");
  expect(candidate.args).toContain("--aot");
  expect(candidate.args).toContain("--trim");
  expect(candidate.args).not.toContain("--bytecode");
  expect(candidate.args).not.toContain("--no-aot");
  for (const { args, name } of [release, candidate]) {
    expect(args[0]).toBe("compile");
    expect(args).toContain("--target=" + host);
    expect(args).toContain("--format=esm");
    expect(args).toContain("--minify");
    expect(args).toContain("--sourcemap=inline");
    expect(args).toContain("--no-compile-autoload-dotenv");
    expect(args).toContain("--no-compile-autoload-bunfig");
    expect(args).toContain("--compile-autoload-package-json");
    expect(args).not.toContain("--aot-allow-code-from-disk");
    expect(args).toContain("--define");
    expect(args[args.indexOf("--define") + 1]).toBe("GUARDIAN_COMPILED=true");
    expect(args).toContain("--outfile=bin/" + name);
    expect(args).toContain("packages/guardian/mcp-lsp-bridge.ts");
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
