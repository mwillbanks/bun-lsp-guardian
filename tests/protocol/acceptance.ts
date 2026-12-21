import type { AnalyticsEventRow } from "../../packages/guardian/src/cli/analytics";

type Observation = Pick<
  AnalyticsEventRow,
  "operation" | "stage" | "client" | "call_key" | "outcome"
>;

// Each input is from one isolated host and profile. Do not infer a client label
// from the launch command if the handshake supplied an unknown identity.
export function attempts(events: Observation[]) {
  const groups = new Map<
    string,
    { client: string; operation: string; attempted: number; failed: number }
  >();
  for (const [key, rows] of Map.groupBy(events, (e) => e.call_key)) {
    if (!key) throw Error("Missing request attribution");
    if (rows.some((row) => row.outcome === "cancelled")) continue;
    const operations = rows.filter((row) => row.stage !== "notification");
    const event =
      operations.find((row) => row.operation !== "tools/call") ?? operations[0];
    if (!event) continue;
    const { operation } = event;
    const client = event.client ?? "unknown";
    const id = client + ":" + operation;
    const group = groups.get(id) ?? {
      client,
      operation,
      attempted: 0,
      failed: 0,
    };
    group.attempted++;
    if (
      operations.some((row) => row.outcome !== "ok" && row.outcome !== "PASS")
    )
      group.failed++;
    groups.set(id, group);
  }
  return [...groups.values()];
}
