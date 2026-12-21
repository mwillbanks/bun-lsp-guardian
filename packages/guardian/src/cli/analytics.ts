import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
// SQLite can hold an exclusive lock during WAL recovery or final checkpoint.
export function openAnalyticsReader(path: string) {
  const reader = new Database(path, { readonly: true });
  try {
    reader.exec("PRAGMA busy_timeout=2500");
    return reader;
  } catch (error) {
    reader.close();
    throw error;
  }
}

function analyticsColumns(db: Database) {
  return db
    .query<{ name: string }, []>("PRAGMA table_info(events)")
    .all()
    .map((column) => column.name);
}

const eventJoin =
  " LEFT JOIN event_context ON event_context.event_rowid = events.rowid AND event_context.event_session = events.session";

function hasContext(db: Database) {
  return !!db
    .query(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'event_context'",
    )
    .get();
}

export interface AnalyticsEventRow {
  ts: number;
  session: string;
  operation: string;
  outcome: string;
  ms: number;
  bytes: number;
  executed: number | null;
  reused: number | null;
  dropped: number;
  client?: string | null;
  call_key?: string | null;
  stage?: string | null;
  reason?: string | null;
  build?: string | null;
  protocol?: string | null;
}

export function readAnalyticsEvents(
  db: Database,
  columns = analyticsColumns(db),
  contextual = hasContext(db),
) {
  const extras = [
    "request_key",
    "owner_key",
    "revision_key",
    "client",
    "types_reset",
  ]
    .filter((name) => columns.includes(name))
    .map((name) => "," + name)
    .join("");
  const metadata = contextual ? ",call_key,stage,reason,build,protocol" : "";
  const from = contextual ? "events" + eventJoin : "events";
  return db
    .query<AnalyticsEventRow, []>(
      `SELECT ts,session,operation,outcome,ms,bytes,executed,reused,dropped${extras}${metadata} FROM ${from} ORDER BY events.rowid`,
    )
    .all();
}

const requestCounts = `
  , count(distinct call_key) FILTER (WHERE stage != 'notification') AS requests
  , count(distinct call_key) FILTER (WHERE stage = 'discovery') AS discovery
  , count(distinct call_key) FILTER (WHERE stage = 'transport') AS transport
  , count(distinct call_key) FILTER (WHERE reason = 'disconnected') AS disconnections
  , count(distinct call_key) FILTER (WHERE stage IN ('execution', 'verification')) AS executions
  , count(distinct call_key) FILTER (WHERE outcome = 'cancelled') AS cancellations
  , count(distinct call_key) FILTER (WHERE stage = 'verification') AS verdicts
  , count(distinct call_key) FILTER (WHERE reason = 'verified') AS verified_outcomes
  , count(*) FILTER (WHERE stage IS NULL) AS legacy_events
`;

export function analytics(home: string, args: string[]) {
  const rest = args.slice();
  if (rest.at(-2) === "--format" && rest.at(-1) === "json") rest.splice(-2);
  const mode = rest[0] ?? "summary";
  if (
    rest.length > 1 ||
    ![
      "summary",
      "sessions",
      "tools",
      "performance",
      "duplicates",
      "export",
    ].includes(mode)
  )
    throw Error(
      "Expected sessions|tools|performance|duplicates|export [--format json]",
    );
  const path = join(home, ".guardian-analytics/events.sqlite");
  if (!existsSync(path))
    throw Error(
      "No local data. Enable GUARDIAN_TELEMETRY=1 and restart Guardian.",
    );
  const db = openAnalyticsReader(path);
  try {
    const columns = analyticsColumns(db);
    const keyed = columns.includes("request_key");
    const contextual = hasContext(db);
    const aggregate =
      "count(*) events, count(distinct session) sessions, sum(executed) executed, sum(reused) reused, sum(dropped) dropped, sum(bytes) bytes" +
      (contextual ? requestCounts : "");
    if (mode === "export") return readAnalyticsEvents(db, columns, contextual);
    if (mode === "duplicates") {
      if (!keyed) throw Error("No request fingerprints in this database");
      return db
        .query(
          "SELECT operation,request_key,count(*) calls,count(*)-1 repeated_requests,sum(executed) executed,sum(reused) reused FROM events WHERE request_key IS NOT NULL AND operation IN ('get_status','get_coverage') GROUP BY operation,request_key HAVING count(*)>1 ORDER BY calls DESC",
        )
        .all();
    }
    if (mode === "performance")
      return db
        .query(
          "WITH ranked AS (SELECT operation,ms,row_number() OVER (PARTITION BY operation ORDER BY ms) r,count(*) OVER (PARTITION BY operation) n FROM events) SELECT operation,count(*) calls,min(ms) FILTER(WHERE r*2>=n) p50_ms,min(ms) FILTER(WHERE r*100>=95*n) p95_ms FROM ranked GROUP BY operation",
        )
        .all();
    const group =
      mode === "sessions" ? "session" : mode === "tools" ? "operation" : "";
    return db
      .query(
        "SELECT " +
          (group ? group + "," : "") +
          aggregate +
          " FROM events" +
          (contextual ? eventJoin : "") +
          (group ? " GROUP BY " + group : ""),
      )
      .all();
  } finally {
    db.close();
  }
}
