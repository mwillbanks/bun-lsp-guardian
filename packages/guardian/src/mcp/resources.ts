import type { Diagnostic } from "../lsp/providers";
import { record, type Fields } from "./protocol";

export function resolveEvidence(
  result: Fields,
  files: string[] = [],
  expected?: {
    scopeDigest: string;
    revision: string;
    generation: number;
    id: string;
  },
) {
  if (result.status === "STALE") return "stale";
  if (result.status === "UNAVAILABLE") return "unavailable";
  if (result.status === "PENDING" || result.pending === true) return "pending";
  const key = scopeKey(result, files);
  if (!key) return "unknown";
  if (
    expected &&
    (expected.scopeDigest !== Bun.SHA256.hash(key, "hex") ||
      expected.revision !== result.revision ||
      expected.generation !== result.generation ||
      expected.id !== result.id)
  )
    return "stale";
  return result.status === "FAIL" ? "failed" : "current";
}
function scopeKey(result: Fields, files?: string[]) {
  const providers = result.providers;
  if (
    !record(providers) ||
    !result.ownerId ||
    !result.revision ||
    !Number.isSafeInteger(result.generation) ||
    result.verifiedGeneration !== result.generation ||
    !["PASS", "FAIL"].includes(String(result.status))
  )
    return;
  const names = Object.keys(providers).sort();
  if (!["tests", "types", "lint"].every((name) => names.includes(name))) return;
  for (const name of names) {
    const p = providers[name];
    if (
      !record(p) ||
      typeof p.required !== "boolean" ||
      (p.required &&
        (p.generation !== result.generation ||
          !["PASS", "FAIL"].includes(String(p.state)) ||
          (p.state === "FAIL" && result.status === "PASS")))
    )
      return;
  }
  return JSON.stringify([
    result.ownerId,
    result.workspaceId ?? result.ownerId,
    result.scope,
    [...new Set((files ?? []).map((p) => p.replace(/^\.\//, "")))].sort(),
    result.coverageMode ?? result.coverage ?? false,
    names.map((name) => [name, (providers[name] as Fields).required]),
  ]);
}

type Snapshot = {
  key: string | undefined;
  pages: Map<string, string>;
  size: number;
  diagnostics: Map<string, Diagnostic>;
};
const limit = 4_000_000;

// Connection-local capabilities. A read is historical and never invokes a verifier.
export class EvidenceResources {
  private readonly snapshots = new Map<string, Snapshot>();
  private retained = 0;

  accepts(uri: string) {
    return this.snapshots.has(uri);
  }

  matches(uri: string, result: Fields, files?: string[]) {
    const prior = this.snapshots.get(uri);
    return !!prior?.key && prior.key === scopeKey(result, files);
  }

  save(result: Fields, files?: string[], baseline?: string) {
    return this.store(result, files, baseline, crypto.randomUUID());
  }

  update(uri: string, result: Fields, files?: string[]) {
    const old = this.snapshots.get(uri);
    if (!old) return false;
    const stale =
      result.transition === "invalidated" || result.transition === "gap";
    if (!stale && !this.matches(uri, result, files)) return false;
    // Keep the original diagnostics and explicit comparison baseline immutable.
    // Stream summaries never carry logs, so do not imply an empty error list.
    const {
      ownerId,
      revision,
      generation,
      scope,
      workspaceStatus,
      id,
      selected,
      pending,
    } = result;
    const summary = JSON.stringify({
      historical: true,
      summaryOnly: true,
      diagnosticCount: null,
      ownerId,
      revision,
      generation,
      scope,
      workspaceStatus,
      id,
      selected,
      pending,
      status: stale ? "STALE" : result.status,
      verifiedGeneration: stale ? null : result.verifiedGeneration,
    });
    const delta =
      Buffer.byteLength(summary) - Buffer.byteLength(old.pages.get(uri)!);
    if (this.retained + delta > limit) {
      this.snapshots.delete(uri);
      this.retained -= old.size;
      return true;
    }
    this.retained += delta;
    old.size += delta;
    old.pages.set(uri, summary);
    return true;
  }

  private store(
    result: Fields,
    files: string[] | undefined,
    baseline: string | undefined,
    token: string,
  ) {
    const key = scopeKey(result, files);
    const prior = baseline ? this.snapshots.get(baseline) : undefined;
    const before =
      key && prior?.key === key
        ? prior.diagnostics
        : new Map<string, Diagnostic>();
    const {
      diagnostics = [],
      ownerId,
      revision,
      generation,
      verifiedGeneration,
      scope,
      status,
      workspaceStatus,
      id,
      selected,
      pending,
    } = result;
    const current = new Map(
      (diagnostics as Diagnostic[]).map((d) => [JSON.stringify(d), d]),
    );
    const added = [...current]
      .filter(([k]) => !before.has(k))
      .map(([, d]) => d);
    const cleared = [...before]
      .filter(([k]) => !current.has(k))
      .map(([, d]) => d);

    const receiptUri = "guardian://receipt/" + token;
    const diagnosticsUri = "guardian://diagnostics/" + token;
    const pages = new Map<string, string>();
    const receipt = JSON.stringify({
      historical: true,
      stateAtCapture: resolveEvidence(result, files),
      scopeDigest: key ? Bun.SHA256.hash(key, "hex") : undefined,
      ownerId,
      revision,
      generation,
      verifiedGeneration,
      scope,
      status,
      workspaceStatus,
      id,
      selected,
      pending,
      diagnosticCount: current.size,
      diagnosticsUri,
    });
    pages.set(receiptUri, receipt);
    let size = Buffer.byteLength(receipt) + Buffer.byteLength(key ?? "");
    const rows = [...current.values()];
    for (let start = 0; start === 0 || start < rows.length; start += 50) {
      const path = (offset: number) =>
        offset ? diagnosticsUri + "/" + offset : diagnosticsUri;
      const page = JSON.stringify({
        historical: true,
        diagnostics: rows.slice(start, start + 50),
        nextUri: start + 50 < rows.length ? path(start + 50) : undefined,
      });
      size += Buffer.byteLength(page);
      if (size > limit || Buffer.byteLength(page) > 256_000)
        return {
          added,
          cleared,
          receiptUri: undefined,
          diagnosticsUri: undefined,
        };
      pages.set(path(start), page);
    }
    const existing = this.snapshots.get(receiptUri);
    if (existing) {
      this.retained -= existing.size;
      this.snapshots.delete(receiptUri);
    }
    while (this.snapshots.size >= 16 || this.retained + size > limit) {
      const [uri, oldest] = this.snapshots.entries().next().value!;
      this.retained -= oldest.size;
      this.snapshots.delete(uri);
    }
    this.snapshots.set(receiptUri, { key, pages, size, diagnostics: current });
    this.retained += size;
    return { receiptUri, diagnosticsUri, added, cleared };
  }

  read(uri: string, modern = true) {
    for (const snapshot of this.snapshots.values()) {
      const text = snapshot.pages.get(uri);
      if (text !== undefined)
        return {
          contents: [{ uri, mimeType: "application/json", text }],
          ...(modern ? { ttlMs: 0, cacheScope: "private" } : {}),
        };
    }
    return undefined;
  }
}
