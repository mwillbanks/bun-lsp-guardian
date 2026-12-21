import { readFileSync } from "node:fs";
import { join } from "node:path";

export function fullStudyRoot() {
  return join(import.meta.dir, "../../../bin/full-study");
}

export function matrixPluginRoot() {
  return join(import.meta.dir, "../../opencode-guardian");
}

export function matrixAdapterEntry(plugin: string) {
  const metadata = JSON.parse(
    readFileSync(join(plugin, "package.json"), "utf8"),
  );
  const entry: unknown = metadata.exports?.["."];
  if (typeof entry !== "string" || !entry.startsWith("./"))
    throw Error("Expected a local OpenCode adapter package export");
  return join(plugin, entry);
}

export function adapterDigest(entry: string, remedy: string) {
  try {
    return Bun.SHA256.hash(readFileSync(entry), "hex");
  } catch {
    throw Error("Cannot read the built OpenCode adapter; " + remedy);
  }
}

export function requireStudyIdentity(path: string, manifests: object[]) {
  const previous = readFileSync(path, "utf8");
  if (!manifests.some((manifest) => JSON.stringify(manifest) === previous))
    throw Error(
      "Study identity changed; restore the original artifacts or use a new run ID",
    );
}
