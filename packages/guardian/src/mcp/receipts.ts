import type { Diagnostic } from "../lsp/providers";
import type { Fields } from "./protocol";

function shorten(value: unknown, limit: number) {
  const text = String(value).replace(/\s+/g, " ").trim();
  return text.length <= limit ? text : text.slice(0, limit - 1) + "…";
}

export function brief(result: Fields): string {
  const { status, selected, scope, id } = result;
  const parts = [String(status)];
  if (scope) parts.push(String(scope));
  if (typeof selected === "number")
    parts.push(`${selected} suite${selected === 1 ? "" : "s"}`);
  if (scope === "affected" && typeof result.workspaceStatus === "string")
    parts.push("workspace " + result.workspaceStatus);
  if (typeof result.pending === "number")
    parts.push(result.pending + " pending");
  if (Array.isArray(result.skippedTargets) && result.skippedTargets.length)
    parts.push(result.skippedTargets.length + " skipped targets");
  const providers = Object.entries(
    (result.providers ?? {}) as Record<string, Fields>,
  );
  const clean = providers
    .filter(([name, p]) => name !== "tests" && p.state === "PASS")
    .map(([name]) => name);
  if (clean.length && status === "PASS") parts.push(clean.join("/") + " clean");
  for (const [name, p] of providers)
    if (p.state !== "PASS" && p.state !== "FAIL")
      parts.push(`${name} ${p.state}`);
  if (status !== "PASS") {
    const diagnostics = result.diagnostics as Diagnostic[] | undefined;
    const first =
      diagnostics?.find((d) => d.severity === "error") ?? diagnostics?.[0];
    if (first) {
      const source = [first.server, first.code]
        .filter((v) => v != null)
        .join(" ");
      parts.push(
        `${shorten(first.file, 80)}:${first.line} ${source ? shorten(source, 48) + " " : ""}${shorten(first.message, 160)}`,
      );
      const count =
        typeof result.diagnosticCount === "number"
          ? result.diagnosticCount
          : diagnostics?.length;
      if (count && count > 1) parts.push(`+${count - 1} more`);
    } else {
      const failed = providers.find(
        ([, p]) => p.state === "FAIL" || p.state === "UNAVAILABLE",
      );
      const reason = result.reason ?? failed?.[1].reason;
      if (failed?.[1].state === "FAIL") parts.push(failed[0]);
      if (reason) parts.push(shorten(reason, 160));
    }
    parts.push(id ? `detail ${id}` : "detail unavailable");
  }
  return parts.join(" · ");
}

export function projectBrief(version: string, value: Fields, evidence: Fields) {
  const verdict = brief(value);
  return {
    content: [{ type: "text", text: verdict }],
    ...(version === "2024-11-05" ? {} : { structuredContent: { verdict } }),
    _meta: { "guardian/evidence": evidence },
  };
}
