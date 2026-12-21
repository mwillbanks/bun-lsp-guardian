import {
  readFileSync,
  realpathSync,
  readdirSync,
  statSync,
  lstatSync,
} from "node:fs";
import { relative, resolve, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

export const isTest = (file: string) =>
  /[._](test|spec)\.[cm]?[jt]sx?$/.test(file);
export const isCode = (file: string) => /\.[cm]?[jt]sx?$/.test(file);
export const isConfig = (file: string) =>
  !/\.(?:md|mdx)$/i.test(file) &&
  /(?:^|\/)(?:package\.json|bun\.lockb?|bunfig\.toml|\.(?:gitignore|eslintignore|eslintrc(?:\.\w+)?|oxlintrc\.jsonc?)|.*config.*\.[cm]?[jt]s(?:on)?|.*(?:preload|setup).*|\.env.*|.*\.snap)$/.test(
    file,
  );
const ignore = new Set([
  "node_modules",
  ".git",
  ".next",
  "dist",
  "build",
  "coverage",
  ".turbo",
  ".bun-test-lsp",
  ".ast-mcp",
]);
const benchmarkOutput = ["bin", "benchmarks"];
export const lintExclusions = [
  ...Array.from(ignore, (name) => "**/" + name + "/**"),
  benchmarkOutput.join("/") + "/**",
];
export const ignored = (name: string) => {
  const parts = name.split(/[\\/]/);
  return (
    benchmarkOutput.every((name, index) => parts[index] === name) ||
    parts.some((segment) => ignore.has(segment))
  );
};

export function canonical(root: string, path: string) {
  const absolute = resolve(
    root,
    path.startsWith("file:") ? fileURLToPath(path) : path.replaceAll("\\", "/"),
  );
  let target = absolute;
  try {
    target = realpathSync(absolute);
  } catch {
    /* Deleted dependencies retain their last path. */
  }
  return relative(root, target).replaceAll("\\", "/");
}

export const outside = (file: string) =>
  !file ||
  file === ".." ||
  file.startsWith("../") ||
  isAbsolute(file) ||
  /^[a-z]:/i.test(file);

export function skippedTarget(root: string, file: string) {
  if (outside(file) || (!ignored(file) && isInput(file))) return;
  if (!statSync(resolve(root, file), { throwIfNoEntry: false })?.isFile())
    return;
  return ignored(file) ? "ignored" : "non-input";
}

export const isInput = (file: string) =>
  isCode(file) ||
  isConfig(file) ||
  /\.(json|toml|css|html|yaml|yml|txt|graphql|sql)$/.test(file);

export interface Snapshot {
  fingerprint: string;
  files: Map<string, string>;
  tests: string[];
  sources?: ReadonlyMap<string, string>;
  links?: ReadonlyMap<string, string>;
  probes?: ReadonlyMap<string, string>;
}

export function snapshot(root: string): Snapshot {
  const files = new Map<string, string>();
  const directories = new Set([""]);
  const aliases: string[] = [];
  function visit(directory: string) {
    for (const entry of readdirSync(resolve(root, directory), {
      withFileTypes: true,
    }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const file = directory ? directory + "/" + entry.name : entry.name;
      if (ignored(file)) continue;
      if (entry.isSymbolicLink()) aliases.push(file);
      else if (entry.isDirectory()) {
        directories.add(file);
        visit(file);
      } else if (entry.isFile() && isInput(file)) {
        files.set(
          file,
          Bun.SHA256.hash(readFileSync(resolve(root, file)), "hex"),
        );
      }
    }
  }
  visit("");
  const links = collectLinks(aliases, files, directories, nativeIO(root));
  return {
    files,
    links,
    tests: [...files.keys()].filter(isTest),
    fingerprint: fingerprint(files, links),
  };
}

export interface FileMetadata {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}
export interface InventoryIO {
  list(
    directory: string,
  ): { name: string; directory: boolean; file: boolean; symbolic?: boolean }[];
  link?(file: string): {
    target: string;
    directory: boolean;
    identity?: string;
  };
  stat(file: string): FileMetadata;
  read(file: string): Uint8Array;
}
const metadataKey = (value: FileMetadata) =>
  [value.dev, value.ino, value.size, value.mtimeNs, value.ctimeNs].join(":");
// Coarse clocks cannot distinguish two equal-sized writes in one clock tick.
const precise = (value: FileMetadata) =>
  value.mtimeNs % 1_000_000n !== 0n && value.ctimeNs % 1_000_000n !== 0n;

function nativeIO(root: string): InventoryIO {
  return {
    list: (directory) =>
      readdirSync(resolve(root, directory), { withFileTypes: true }).map(
        (entry) => ({
          name: entry.name,
          directory: entry.isDirectory(),
          file: entry.isFile(),
          symbolic: entry.isSymbolicLink(),
        }),
      ),
    link: (file) => {
      const path = resolve(root, file),
        before = metadataKey(lstatSync(path, { bigint: true }));
      const target = relative(
        realpathSync(root),
        realpathSync(path),
      ).replaceAll("\\", "/");
      const directory = statSync(path).isDirectory();
      if (metadataKey(lstatSync(path, { bigint: true })) !== before)
        throw Error("Symlink changed during reconciliation");
      return { target, directory, identity: before };
    },
    stat: (file) => statSync(resolve(root, file), { bigint: true }),
    read: (file) => readFileSync(resolve(root, file)),
  };
}
function collectLinks(
  paths: string[],
  files: ReadonlyMap<string, string>,
  directories: ReadonlySet<string>,
  io: InventoryIO,
  identities?: Map<string, string | undefined>,
) {
  const links = new Map<string, string>();
  for (const path of paths) {
    if (!io.link) throw Error("Untracked symlink input: " + path);
    let link: ReturnType<NonNullable<InventoryIO["link"]>>;
    try {
      link = io.link(path);
    } catch {
      throw Error("Untracked symlink input: " + path);
    }
    const target = link.target;
    if (!link.directory && !isInput(path) && !isInput(target)) {
      // An imported asset can be redirected without touching either endpoint.
      if (!outside(target) && !ignored(target)) {
        links.set(path, target);
        identities?.set(path, link.identity);
      }
      continue;
    }
    if (
      isAbsolute(target) ||
      target === ".." ||
      target.startsWith("../") ||
      ignored(target) ||
      !(link.directory ? directories.has(target) : files.has(target))
    )
      throw Error("Untracked or external symlink input: " + path);
    links.set(path, target);
    identities?.set(path, link.identity);
  }
  return links;
}
function fingerprint(
  files: ReadonlyMap<string, string>,
  links: ReadonlyMap<string, string>,
) {
  return Bun.SHA256.hash(
    JSON.stringify(
      links.size ? { files: [...files], links: [...links] } : [...files],
    ),
    "hex",
  );
}
// Probe only resolved dependencies, never enumerate excluded output trees.
// Keep absent paths in the probe set so recreation changes the next snapshot.
export function includeGenerated(
  root: string,
  base: Snapshot,
  paths: ReadonlySet<string>,
): Snapshot {
  if (!paths.size) return base;
  const files = new Map(base.files);
  const sources = new Map(base.sources);
  const probes = new Map<string, string>();
  for (const file of [...paths].sort()) {
    try {
      if (outside(file) || canonical(root, file) !== file)
        throw Error("Redirected generated input: " + file);
      const path = resolve(root, file);
      // A formerly absent specifier may become a directory. Only regular
      // files contribute bytes; directory members resolve through the graph.
      const before = statSync(path, { bigint: true });
      if (!before.isFile()) continue;
      const key = metadataKey(before);
      const bytes = readFileSync(path);
      if (metadataKey(statSync(path, { bigint: true })) !== key)
        throw Error("Workspace changed while reading " + file);
      probes.set(file, key);
      files.set(file, Bun.SHA256.hash(bytes, "hex"));
      if (isCode(file) || isConfig(file))
        sources.set(file, bytes.toString("utf8"));
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ))
        throw error;
    }
  }
  return {
    ...base,
    files,
    probes,
    sources,
    fingerprint: fingerprint(files, base.links ?? new Map()),
  };
}

export function createInventory(
  root: string,
  io: InventoryIO = nativeIO(root),
) {
  type Record = { metadata: string; digest: string; source: string };
  let cache = new Map<string, Record>();
  let aliases = new Map<string, string>();
  let aliasIdentities = new Map<string, string | undefined>();
  const dirty = new Set<string>();
  let invalid = false;
  const metrics = { scans: 0, reads: 0, bytes: 0, statChecks: 0, cacheHits: 0 };
  const stat = (file: string) => {
    metrics.statChecks++;
    return io.stat(file);
  };
  return {
    metrics,
    changedSinceScan(file?: string, probes?: ReadonlyMap<string, string>) {
      if (file === undefined || invalid) return true;
      const alias = relative(root, resolve(root, file)).replaceAll("\\", "/");
      if (aliases.has(alias)) {
        try {
          const target = io.link?.(alias);
          if (
            !target ||
            target.target !== aliases.get(alias) ||
            target.identity !== aliasIdentities.get(alias)
          )
            return true;
          if (target.directory) return false;
          const previous =
              cache.get(target.target)?.metadata ?? probes?.get(target.target),
            current = stat(target.target);
          return (
            !previous || !precise(current) || previous !== metadataKey(current)
          );
        } catch {
          return true;
        }
      }
      const id = canonical(root, file);
      if (dirty.has(id)) return true;
      const previous = cache.get(id)?.metadata ?? probes?.get(id);
      try {
        const current = stat(id);
        return (
          !previous || !precise(current) || previous !== metadataKey(current)
        );
      } catch (error) {
        return !(
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT" &&
          !previous
        );
      }
    },
    invalidate(file?: string) {
      if (file === undefined) invalid = true;
      else dirty.add(canonical(root, file));
    },
    scan(): Snapshot {
      metrics.scans++;
      const next = new Map<string, Record>();
      const files = new Map<string, string>();
      const sources = new Map<string, string>();
      const directories = new Set([""]);
      const symbolic: string[] = [];
      function visit(directory: string) {
        for (const entry of io
          .list(directory)
          .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
          const file = directory ? directory + "/" + entry.name : entry.name;
          if (ignored(file)) continue;
          if (entry.symbolic) {
            symbolic.push(file);
            continue;
          }
          if (entry.directory) {
            directories.add(file);
            visit(file);
            continue;
          }
          if (!entry.file || !isInput(file)) continue;
          const before = stat(file),
            key = metadataKey(before),
            previous = cache.get(file);
          let record: Record;
          if (
            !invalid &&
            !dirty.has(file) &&
            precise(before) &&
            previous?.metadata === key
          ) {
            record = previous;
            metrics.cacheHits++;
          } else {
            const bytes = io.read(file);
            metrics.reads++;
            metrics.bytes += bytes.byteLength;
            if (metadataKey(stat(file)) !== key)
              throw new Error("Workspace changed while reading " + file);
            record = {
              metadata: key,
              digest: Bun.SHA256.hash(bytes, "hex"),
              source: new TextDecoder().decode(bytes),
            };
          }
          next.set(file, record);
          files.set(file, record.digest);
          sources.set(file, record.source);
        }
      }
      visit("");
      const identities = new Map<string, string | undefined>();
      const links = collectLinks(symbolic, files, directories, io, identities);
      cache = next;
      aliases = links;
      aliasIdentities = identities;
      dirty.clear();
      invalid = false;
      return {
        files,
        sources,
        links,
        tests: [...files.keys()].filter(isTest),
        fingerprint: fingerprint(files, links),
      };
    },
  };
}
