import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { canonical, type Snapshot } from "./inventory";

type Paths = Record<string, string[]>;

// Read consumer configuration on each graph revision. Bun's embedded resolver
// can retain an earlier tsconfig or use the compiler project's aliases.
export function resolver(root: string, snapshot: Snapshot) {
  const read = (file: string) =>
    snapshot.sources?.get(file) ?? readFileSync(resolve(root, file), "utf8");
  const redirects = [...(snapshot.links ?? [])].sort(
    (a, b) => b[0].length - a[0].length,
  );
  const aliases = new Map<string, { base: string; paths: Paths }>();
  const packages = new Map<string, { dir: string; entry?: string }>();
  const preloads = new Set<string>();
  for (const file of snapshot.files.keys()) {
    const path = resolve(root, file);
    const dir = dirname(path);
    if (/(^|\/)tsconfig\.json$/.test(file)) {
      const config = Bun.JSONC.parse(read(file)) as {
        compilerOptions?: { baseUrl?: string; paths?: Paths };
      };
      const options = config.compilerOptions;
      if (options?.paths)
        aliases.set(dir, {
          base: resolve(dir, options.baseUrl ?? "."),
          paths: options.paths,
        });
    } else if (/(^|\/)package\.json$/.test(file)) {
      const pkg = JSON.parse(read(file));
      const entry = pkg.exports?.["."] ?? pkg.exports ?? pkg.module ?? pkg.main;
      if (pkg.name)
        packages.set(pkg.name, {
          dir,
          entry: typeof entry === "string" ? entry : undefined,
        });
    } else if (/(^|\/)bunfig\.toml$/.test(file)) {
      const config = Bun.TOML.parse(read(file)) as {
        preload?: string | string[];
        test?: { preload?: string | string[] };
      };
      for (const spec of [
        config.preload ?? [],
        config.test?.preload ?? [],
      ].flat()) {
        preloads.add(
          local(dir, spec) ?? canonical(root, Bun.resolveSync(spec, dir)),
        );
      }
    }
  }
  function local(base: string, spec: string) {
    const id = canonical(root, resolve(base, spec));
    for (const suffix of [
      "",
      ".tsx",
      ".ts",
      ".jsx",
      ".js",
      ".mjs",
      ".mts",
      ".cjs",
      ".cts",
      "/index.tsx",
      "/index.ts",
      "/index.jsx",
      "/index.js",
    ]) {
      let target = id + suffix;
      for (const [alias, destination] of redirects)
        if (target === alias || target.startsWith(alias + "/")) {
          target = destination + target.slice(alias.length);
          if (target.startsWith("/")) target = target.slice(1);
          break;
        }
      if (snapshot.files.has(target)) return target;
    }
  }
  function lookup(path: string, spec: string) {
    const dir = dirname(path);
    if (spec.startsWith("."))
      return local(dir, spec) ?? canonical(root, Bun.resolveSync(spec, dir));
    for (let parent = dir; ; parent = dirname(parent)) {
      const alias = aliases.get(parent);
      if (alias) {
        for (const [pattern, targets] of Object.entries(alias.paths)) {
          const [prefix, suffix] = pattern.split("*");
          if (
            suffix === undefined
              ? pattern !== spec
              : !spec.startsWith(prefix) || !spec.endsWith(suffix)
          )
            continue;
          const value =
            suffix === undefined
              ? ""
              : spec.slice(prefix.length, spec.length - suffix.length);
          for (const target of targets) {
            const id = local(
              alias.base,
              target.replaceAll("*", () => value),
            );
            if (id) return id;
          }
        }
        break;
      }
      if (parent === root || parent === dirname(parent)) break;
    }
    const pkg = packages.get(spec);
    if (pkg?.entry)
      return (
        local(pkg.dir, pkg.entry) ??
        canonical(root, resolve(pkg.dir, pkg.entry))
      );
    return canonical(root, Bun.resolveSync(spec, dir));
  }
  return { lookup, preloads };
}
