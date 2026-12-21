import type { Attempt } from "./session";
import { createHash } from "node:crypto";
const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");
export function evidenceScope(tool: string, scope: unknown, files: unknown) {
  if (typeof scope === "string") return scope;
  if (!Array.isArray(files) || !files.length) return "workspace";
  if (tool === "get_status") return "affected";
  return tool === "get_coverage" || tool === "force_run"
    ? "targeted"
    : "workspace";
}

export function requestScopeHash(tool: string, scope: unknown, files: unknown) {
  return digest(
    JSON.stringify([
      tool,
      typeof scope === "string" ? scope : "workspace",
      Array.isArray(files) ? [...files].sort() : [],
    ]),
  );
}

const counters = [
  "input",
  "cachedInput",
  "cacheWriteInput",
  "output",
  "reasoning",
] as const;
export type TeamMetrics = ReturnType<typeof summarizeTeam>;
export function summarizeTeam(a: Attempt) {
  const steps = a.roles.flatMap((r) => r.timeline ?? []);
  const deliveries = steps.flatMap((s) => s.deliveries);
  const dispatchUnknown =
    !a.roles.length ||
    a.roles.some(
      (r) =>
        r.dispatchUnknown !== false ||
        !r.usage ||
        !r.timeline?.length ||
        r.timeline.some(
          (step, index) =>
            step.role !== r.role ||
            step.arm !== a.arm ||
            step.step !== index + 1 ||
            !step.usage ||
            step.fixtureDigest !== a.pair.digest,
        ) ||
        counters.some(
          (key) =>
            r.usage?.[key] == null ||
            r.timeline?.some((s) => s.usage?.[key] == null) ||
            r.timeline?.reduce((n, s) => n + (s.usage?.[key] ?? 0), 0) !==
              r.usage?.[key],
        ),
    );
  const duration = (category: string) => {
    const calls = deliveries.filter(
      (d) => d.category === category && !d.repeated,
    );
    return dispatchUnknown || calls.some((d) => d.durationMs == null)
      ? null
      : calls.reduce((n, d) => n + (d.durationMs ?? 0), 0);
  };
  const requests = a.ledger.events
    .filter((e) => e.provider === "status")
    .map((e) => ({
      role: e.role,
      requestId: digest(e.requestId ?? ""),
      scopeHash: digest(e.unit),
      revision: e.revision,
      durationMs: e.end - e.start,
    }));
  return {
    checkpoints: a.roles.map((r) => ({
      role: r.role,
      lifecycle: r.lifecycle,
      edits: r.edits,
      instructions: r.instructions,
      cleanupMs: r.cleanupMs,
    })),
    setupMs: a.timing?.setupMs ?? null,
    handoffMs: a.timing?.handoffMs ?? null,
    firstEvidenceMs: a.timing?.firstEvidenceMs ?? null,
    leadMs: a.timing?.leadMs ?? null,
    confirmationMs: a.confirmationMs,
    providerMs: a.ledger.verificationMs,
    transportMs: requests.reduce(
      (total, request) => total + request.durationMs,
      0,
    ),
    workerMs: a.timing?.workerMs ?? null,
    wallMs: a.agentMs + a.graderMs,
    graderMs: a.graderMs,
    steps,
    dispatchUnknown,
    requests,
    discoveryMs: duration("discovery"),
    skillMs: duration("skill"),
    stepMs: steps.length
      ? steps.reduce((n, s) => n + s.endMs - s.startMs, 0)
      : null,
    summaryTokens: a.roles
      .flatMap((r) => r.receipts)
      .reduce(
        (n, r) => (r.category === "summary" ? n + (r.tokens ?? 0) : n),
        0,
      ),
    jsonlTokens: a.roles.some((r) => r.jsonlTokens == null)
      ? null
      : a.roles.reduce((n, r) => n + (r.jsonlTokens ?? 0), 0),
    dispatchedTokens: dispatchUnknown
      ? null
      : deliveries.reduce(
          (n, d) =>
            ["verification", "injected", "readback", "compound"].includes(
              d.category,
            )
              ? n + d.tokens
              : n,
          0,
        ),
    repeatedTokens: dispatchUnknown
      ? null
      : deliveries.reduce(
          (n, d) =>
            d.repeated &&
            ["verification", "readback", "compound"].includes(d.category)
              ? n + d.tokens
              : n,
          0,
        ),
  };
}
