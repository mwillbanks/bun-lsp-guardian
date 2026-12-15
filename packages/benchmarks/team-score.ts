import type { ToolResult } from "../../tests/integration/mcp-client";

export type Role = "editor" | "reviewer" | "verifier" | "signoff";

export type Call = {
  role: Role;
  tool: "get_status" | "get_details";
  atMs: number;
  owner: string;
  revision: string;
  generation: number;
  status: string;
  queueMs?: number;
  executed: number;
  reused: boolean;
  id?: string;
};

export function proposal(role: Role, message: string) {
  try {
    const answer = JSON.parse(message);
    if (role === "editor")
      return answer.status === "FAIL" && answer.addend === 0;
    if (role === "reviewer")
      return (
        answer.status === "FAIL" && answer.expected === 1 && answer.actual === 2
      );
    return answer.status === "PASS";
  } catch {
    return false;
  }
}

export function observe(
  role: Role,
  tool: Call["tool"],
  result: ToolResult,
  atMs: number,
): Call {
  const {
    ownerId,
    revision,
    generation,
    verifiedGeneration,
    status,
    providers,
    queueMs,
    executed,
    providersReused,
  } = result;
  const expected = role === "editor" || role === "reviewer" ? "FAIL" : "PASS";
  if (
    !ownerId ||
    typeof ownerId !== "string" ||
    !revision ||
    typeof revision !== "string" ||
    !Number.isSafeInteger(generation) ||
    generation !== verifiedGeneration ||
    status !== expected ||
    providers.tests.state !== expected ||
    providers.types.state !== "PASS" ||
    providers.lint.state !== "PASS" ||
    typeof executed !== "number" ||
    !Number.isSafeInteger(executed) ||
    executed < 0 ||
    typeof providersReused !== "boolean" ||
    (tool === "get_status" &&
      (typeof queueMs !== "number" || !Number.isFinite(queueMs) || queueMs < 0))
  )
    throw Error("Incomplete or incorrect Guardian evidence for " + role);
  return {
    role,
    tool,
    atMs,
    owner: ownerId,
    revision,
    generation,
    status,
    queueMs: typeof queueMs === "number" ? queueMs : undefined,
    executed,
    reused: providersReused,
    id: typeof result.id === "string" ? result.id : undefined,
  };
}

export function summarizeRevision(
  calls: Call[],
  modules: string[],
  suite: string,
) {
  const checks = calls.filter((c) => c.tool === "get_status");
  const roles = new Set(checks.map((c) => c.role));
  const runs = checks.filter((c) => !c.reused).length;
  const duplicateModules = modules.length - new Set(modules).size;
  const reported = checks.reduce((sum, c) => sum + c.executed, 0);
  const revisions = new Set(calls.map((c) => c.revision));
  return {
    revision: checks[0]?.revision,
    statusCalls: checks.length,
    detailLookups: calls.length - checks.length,
    avoidableStatusCalls:
      checks.length - roles.size + Number(roles.has("signoff")),
    queueMs: checks.map((c) => c.queueMs),
    typeChecks: runs,
    lintChecks: runs,
    providerReuse: checks.length - runs,
    modules,
    duplicateModules,
    unreportedLoads: Math.max(0, modules.length - reported),
    reported,
    valid:
      revisions.size === 1 &&
      modules.length === 1 &&
      modules[0] === suite &&
      reported === modules.length &&
      runs === 1,
  };
}
