import { supportedVersions } from "./protocol";

// Embed the worker in the single-file executable. Only normalized events cross the boundary.
const source = `
import {Database} from "bun:sqlite";
import {mkdirSync,lstatSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
const dir=join(root??homedir(),".guardian-analytics");
mkdirSync(dir,{recursive:true,mode:0o700});
const stat=lstatSync(dir);
if(!stat.isDirectory() || (stat.mode & 0o077) || stat.uid!==process.getuid()) throw Error("Unsafe telemetry directory");
const db=new Database(join(dir,"events.sqlite"));
db.exec("PRAGMA busy_timeout=2500");
// Concurrent first opens can race upgrading a read lock to WAL. SQLite
// bypasses busy_timeout on that upgrade. Wait for the winning writer to
// finish without holding a read lock, then confirm the persistent mode.
try {
 db.exec("PRAGMA journal_mode=WAL");
} catch(error) {
 if(error.code!=="SQLITE_BUSY")throw error;
 db.exec("BEGIN IMMEDIATE; COMMIT; PRAGMA journal_mode=WAL");
}
db.exec("PRAGMA synchronous=NORMAL");
db.exec("CREATE TABLE IF NOT EXISTS events(ts INTEGER, session TEXT, operation TEXT, outcome TEXT, ms REAL, bytes INTEGER, executed INTEGER, reused INTEGER, dropped INTEGER)");
db.transaction(()=>{
 const fields=db.query("PRAGMA table_info(events)").all();
 for(const key of ["request_key","owner_key","revision_key","client","types_reset"]){
  if(!fields.some(c=>c.name===key))db.exec("ALTER TABLE events ADD COLUMN "+key+" TEXT");
 }
 // Existing writers use a positional insert into events. Keep its columns intact.
 db.exec("CREATE TABLE IF NOT EXISTS event_context(event_rowid INTEGER PRIMARY KEY, event_session TEXT NOT NULL, call_key TEXT NOT NULL, stage TEXT NOT NULL, reason TEXT NOT NULL, build TEXT NOT NULL, protocol TEXT NOT NULL)");
 db.exec("CREATE TRIGGER IF NOT EXISTS prune_event_context AFTER DELETE ON events BEGIN DELETE FROM event_context WHERE event_rowid=OLD.rowid; END");
 db.exec("DELETE FROM events WHERE ts < unixepoch()-604800");
 db.exec("DELETE FROM events WHERE rowid <= (SELECT rowid FROM events ORDER BY rowid DESC LIMIT 1 OFFSET 100000)");
}).immediate();
const insert=db.prepare("INSERT INTO events (ts,session,operation,outcome,ms,bytes,executed,reused,dropped,request_key,owner_key,revision_key,client,types_reset) VALUES(unixepoch(),?,?,?,?,?,?,?,?,?,?,?,?,?)");
const setContext=db.prepare("INSERT INTO event_context(event_rowid,event_session,call_key,stage,reason,build,protocol) VALUES(?,?,?,?,?,?,?)");
let batch=[],timer;
const save=db.transaction(rows=>{
 for(const [session,credits,row] of rows){
  Atomics.sub(credits,0,1);
  row[6]+=Atomics.exchange(credits,1,0);
  const {lastInsertRowid}=insert.run(session,...row.slice(0,12));
  setContext.run(lastInsertRowid,session,...row.slice(12));
 }
});
function flush(){
 clearTimeout(timer);
 timer=undefined;
 if(batch.length)save(batch);
 batch=[];
}
self.onmessage=({data})=>{
 if(data===null){flush();insert.finalize();setContext.finalize();db.close(true);postMessage("done");return}
 const [session,credits,rows]=data;
 for(const row of rows)batch.push([session,credits,row]);
 if(batch.length>=64)flush();
 else timer??=setTimeout(flush,20);
};
`;
const allowed = new Set([
  "initialize",
  "ping",
  "server/discover",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/read",
  "resources/subscribe",
  "resources/unsubscribe",
  "resources/templates/list",
  "notifications/resources/updated",
  "notifications/cancelled",
  "events/list",
  "subscriptions/listen",
  "events/stream",
  "events/heartbeat",
  "events/event",
  "events/active",
  "resources/updated",
  "notifications/subscriptions/acknowledged",
  "notifications/events/event",
  "notifications/events/heartbeat",
  "notifications/tasks/update",
  "tasks/update",
  "skills/list",
  "skills/get",
  "resources/directory/read",
  "tasks/get",
  "tasks/list",
  "tasks/result",
  "tasks/cancel",
  "get_status",
  "get_details",
  "get_coverage",
  "force_run",
]);
const clients = [
  "codex",
  "chatgpt",
  "claude",
  "grok",
  "opencode",
  "guardian-cli",
  "unknown",
] as const;
type Client = (typeof clients)[number];
const stages = [
  "discovery",
  "transport",
  "execution",
  "verification",
  "notification",
] as const;
type Stage = (typeof stages)[number];
const reasons = [
  "completed",
  "verdict",
  "verified",
  "invalid-json",
  "invalid-request",
  "invalid-params",
  "unsupported-protocol",
  "unknown-method",
  "internal",
  "tool-error",
  "disconnected",
  "cancelled",
] as const;
export type TelemetryReason = (typeof reasons)[number];
const builds = ["source", "compiled", "unknown"] as const;
export type TelemetryBuild = (typeof builds)[number];
const verdicts = new Set([
  "PASS",
  "FAIL",
  "STALE",
  "PENDING",
  "UNAVAILABLE",
  "UNVERIFIED",
  "ERROR",
  "RUNNING",
]);
const outcomes = new Set([...verdicts, "ok", "error", "cancelled", "other"]);

export function normalizeClient(value: unknown): Client {
  if (typeof value !== "string" || value.length > 80) return "unknown";
  const name = value.trim().toLowerCase().replaceAll(/[_ ]+/g, "-");
  if (name === "guardian-cli") return name;
  if (
    /^(?:openai-)?codex(?:-(?:cli|app|desktop|mcp-client|vscode))?$/.test(name)
  )
    return "codex";
  if (/^(?:openai-)?chatgpt(?:-(?:web|desktop|mcp-client))?$/.test(name))
    return "chatgpt";
  if (/^(?:anthropic-)?claude(?:-(?:code|desktop|mcp-client))?$/.test(name))
    return "claude";
  // Grok appends the registration name. Never store arbitrary suffixes.
  if (name === "grok-shell-guardian") return "grok";
  if (/^(?:xai-)?grok(?:-(?:cli|desktop|mcp-client))?$/.test(name))
    return "grok";
  if (/^opencode(?:-(?:cli|mcp-client))?$/.test(name)) return "opencode";
  return "unknown";
}

export function telemetryContext(
  client: unknown,
  version: unknown,
  build: TelemetryBuild = "unknown",
) {
  return {
    callKey: crypto.randomUUID().replaceAll("-", ""),
    client: normalizeClient(client),
    protocol:
      typeof version === "string" && supportedVersions.includes(version)
        ? version
        : "unknown",
    build,
  };
}
export type TelemetryContext = ReturnType<typeof telemetryContext>;

// requestKey fingerprints repeated work. callKey identifies one RPC attempt,
// regardless of how many envelope, execution, or notification events it emits.
export type AnalyticsRow = [
  operation: string,
  outcome: string,
  ms: number,
  bytes: number,
  executed: number | null,
  reused: number | null,
  dropped: number,
  requestKey: string | null,
  ownerKey: string | null,
  revisionKey: string | null,
  client: Client,
  typesReset: "yes" | "no" | null,
  callKey: string,
  stage: Stage,
  reason: TelemetryReason,
  build: TelemetryBuild,
  protocol: string,
];
const count = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
export function validRow(v: unknown): v is AnalyticsRow {
  return (
    Array.isArray(v) &&
    v.length === 17 &&
    v
      .slice(7, 10)
      .every(
        (x) =>
          x === null || (typeof x === "string" && /^[0-9a-f]{64}$/.test(x)),
      ) &&
    clients.includes(v[10]) &&
    (v[11] === null || v[11] === "yes" || v[11] === "no") &&
    typeof v[12] === "string" &&
    /^[0-9a-f]{32}$/.test(v[12]) &&
    stages.includes(v[13]) &&
    reasons.includes(v[14]) &&
    builds.includes(v[15]) &&
    (v[16] === "unknown" || supportedVersions.includes(v[16])) &&
    (allowed.has(v[0]) || v[0] === "other") &&
    outcomes.has(v[1]) &&
    Number.isFinite(v[2]) &&
    v[2] >= 0 &&
    count(v[3]) !== null &&
    (v[4] === null || count(v[4]) !== null) &&
    (v[5] === null || count(v[5]) !== null) &&
    count(v[6]) !== null
  );
}

interface AnalyticsEvent {
  context: TelemetryContext;
  stage: Stage;
  reason: TelemetryReason;
  method: string;
  outcome: string;
  ms: number;
  bytes?: number;
  result?: Record<string, unknown>;
  args?: Record<string, unknown>;
}
export function verificationOutcome(status: unknown): status is string {
  return typeof status === "string" && verdicts.has(status);
}

export function recorder(submit: (row: AnalyticsRow) => void) {
  function recordEvent({
    context,
    stage,
    reason,
    method,
    outcome,
    ms,
    bytes = 0,
    result,
    args,
  }: AnalyticsEvent) {
    try {
      const reset = (
        result?.providers as
          { types?: { metrics?: { reset?: boolean } } } | undefined
      )?.types?.metrics?.reset;
      submit([
        allowed.has(method) ? method : "other",
        outcomes.has(outcome) ? outcome : "other",
        ms,
        bytes,
        count(result?.executed),
        count(result?.reused),
        0,
        result?.ownerId && result.revision && args
          ? Bun.SHA256.hash(
              JSON.stringify([
                result.ownerId,
                result.revision,
                result.scope,
                Array.isArray(args.files) ? args.files.toSorted() : args.files,
                args.tests,
                args.scope,
              ]),
              "hex",
            )
          : null,
        typeof result?.ownerId === "string"
          ? Bun.SHA256.hash(result.ownerId, "hex")
          : null,
        typeof result?.revision === "string"
          ? Bun.SHA256.hash(result.revision, "hex")
          : null,
        context.client,
        typeof reset === "boolean" ? (reset ? "yes" : "no") : null,
        context.callKey,
        stage,
        reason,
        context.build,
        context.protocol,
      ]);
    } catch {
      // Analytics must not fail or interrupt MCP requests.
    }
  }
  return {
    recordEvent,
    record(
      method: string,
      outcome: string,
      ms: number,
      bytes = 0,
      result?: Record<string, unknown>,
      args?: Record<string, unknown>,
      client?: unknown,
    ) {
      const verdict = verificationOutcome(outcome);
      recordEvent({
        context: telemetryContext(client, undefined),
        stage: verdict ? "verification" : "transport",
        reason: verdict ? "verdict" : "completed",
        method,
        outcome,
        ms,
        bytes,
        result,
        args,
      });
    },
  };
}

// Each transport gets a distinct session and a fixed allowance. The worker
// returns capacity through two counters, never callbacks on the MCP thread.
export function startWriter(home = process.env.HOME) {
  const url = URL.createObjectURL(
    new Blob(["const root=" + JSON.stringify(home ?? null) + ";\n", source], {
      type: "application/javascript",
    }),
  );
  let worker: Worker;
  try {
    worker = new Worker(url);
  } catch {
    URL.revokeObjectURL(url);
    return;
  }
  let ended = false,
    closing = false;
  let closeTimer: ReturnType<typeof setTimeout> | undefined;
  const done = Promise.withResolvers<boolean>();
  function end(ok: boolean) {
    if (ended) return;
    ended = true;
    clearTimeout(closeTimer);
    worker.terminate();
    URL.revokeObjectURL(url);
    done.resolve(ok);
  }
  worker.onerror = (e) => {
    e.preventDefault();
    end(false);
  };
  worker.onmessage = ({ data }) => {
    if (data === "done") end(true);
  };
  return {
    session() {
      const session = crypto.randomUUID();
      const credits = new Int32Array(new SharedArrayBuffer(8));
      // Coalesce same-turn records without waiting for worker acknowledgements.
      let pending: AnalyticsRow[] = [];
      function post() {
        if (ended) return;
        Atomics.add(credits, 0, pending.length);
        try {
          worker.postMessage([session, credits, pending]);
        } catch {
          end(false);
        }
        pending = [];
      }
      return (row: AnalyticsRow) => {
        if (ended || closing || !validRow(row)) return;
        if (pending.length + Atomics.load(credits, 0) >= 256) {
          Atomics.add(credits, 1, 1 + row[6]);
          return;
        }
        if (!pending.length) queueMicrotask(post);
        pending.push(row);
      };
    },
    close() {
      if (!closing && !ended) {
        closing = true;
        closeTimer = setTimeout(() => end(false), 5000);
        queueMicrotask(() => {
          if (!ended)
            try {
              worker.postMessage(null);
            } catch {
              end(false);
            }
        });
      }
      return done.promise;
    },
  };
}
export function startAnalytics(
  enabled = process.env.GUARDIAN_TELEMETRY === "1",
  home = process.env.HOME,
) {
  if (!enabled) return;
  const writer = startWriter(home);
  if (writer) return { ...recorder(writer.session()), close: writer.close };
}
