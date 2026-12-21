import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { createHash } from "node:crypto";
export function chooseDelivery(events: boolean, resources: boolean) {
  return events ? "events" : resources ? "resources" : "pull";
}
function record(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object";
}
export function toolBlock(id: string, result: unknown) {
  if (!record(result)) return;
  let text: string;
  if (typeof result.value === "string") text = result.value;
  else if (
    result.type === "error" &&
    record(result.value) &&
    "error" in result.value &&
    "content" in result.value
  )
    text = JSON.stringify(result.value);
  else if (
    Array.isArray(result.value) &&
    result.value.every((p) => p.type === "text" && typeof p.text === "string")
  )
    text = result.value.map((p) => p.text).join("\n");
  else return;
  return {
    id,
    digest: createHash("sha256").update(text).digest("hex"),
    bytes: Buffer.byteLength(text),
    tokens: countTokens(text, { disallowedSpecial: new Set<string>() }),
  };
}
export function delta(
  raw: unknown,
  role: string,
  revision: string,
  prior?: string,
) {
  if (
    !record(raw) ||
    typeof raw.id !== "string" ||
    !/^[a-f0-9]{16,64}$/.test(raw.id) ||
    raw.id === prior ||
    raw.historical === true ||
    raw.expired === true ||
    (raw.status === "PASS" &&
      raw.verifiedGeneration !== undefined &&
      raw.verifiedGeneration !== raw.generation) ||
    raw.revision !== revision ||
    !revision ||
    !Array.isArray(raw.roles) ||
    !raw.roles.includes(role)
  )
    return;
  const { status, scope, selected, workspaceStatus } = raw;
  if (
    (scope !== "affected" && scope !== "workspace") ||
    !["PASS", "FAIL", "STALE", "UNAVAILABLE"].includes(String(status)) ||
    typeof status !== "string" ||
    typeof selected !== "number" ||
    !Number.isSafeInteger(selected) ||
    selected < 0
  )
    return;
  if (
    status === "PASS" &&
    (!selected || (scope === "workspace" && workspaceStatus !== "PASS"))
  )
    return;
  const pending =
    typeof raw.pending === "number" &&
    Number.isSafeInteger(raw.pending) &&
    raw.pending >= 0
      ? "; " + raw.pending + " pending"
      : "";
  const state =
    workspaceStatus === "PASS"
      ? "verified"
      : workspaceStatus === "FAIL"
        ? "failed"
        : "partial";
  return {
    id: raw.id,
    text:
      "Guardian " +
      raw.id.slice(0, 8) +
      ": " +
      status +
      " " +
      scope +
      (Array.isArray(raw.paths) &&
      raw.paths.length > 0 &&
      raw.paths.length <= 5 &&
      raw.paths.every(
        (v) => typeof v === "string" && /^[\w./-]{1,120}$/.test(v),
      )
        ? " " + raw.paths.join(",")
        : "") +
      " (" +
      selected +
      " suites); workspace " +
      state +
      pending +
      ". " +
      (status === "PASS"
        ? "Current on this revision. Reuse for matching scope without another status call."
        : "Check current evidence."),
  };
}
