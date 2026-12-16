// Embed the worker in the single-file executable. Only normalized counters cross the boundary.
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
db.exec("PRAGMA busy_timeout=2500; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL");
db.exec("CREATE TABLE IF NOT EXISTS events(ts INTEGER, session TEXT, operation TEXT, outcome TEXT, ms REAL, bytes INTEGER, executed INTEGER, reused INTEGER, dropped INTEGER)");
db.exec("DELETE FROM events WHERE ts < unixepoch()-604800");
db.transaction(()=>{
 const fields=db.query("PRAGMA table_info(events)").all();
 for(const key of ["request_key","owner_key","revision_key","client","types_reset"]){
 if(!fields.some(c=>c.name===key))db.exec("ALTER TABLE events ADD COLUMN "+key+" TEXT");
 }
 db.exec("DELETE FROM events WHERE rowid <= (SELECT rowid FROM events ORDER BY rowid DESC LIMIT 1 OFFSET 100000)");
}).immediate();
const insert=db.prepare("INSERT INTO events VALUES(unixepoch(),?,?,?,?,?,?,?,?,?,?,?,?,?)");
let batch=[],timer;
const save=db.transaction(rows=>{
 for(const [session,credits,row] of rows){
  Atomics.sub(credits,0,1);
  row[6]+=Atomics.exchange(credits,1,0);
  insert.run(session,...row);
 }
});
function flush(){
 clearTimeout(timer);
 timer=undefined;
 if(batch.length)save(batch);
 batch=[];
}
self.onmessage=({data})=>{
 if(data===null){flush();insert.finalize();db.close(true);postMessage("done");return}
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
export type AnalyticsRow = [
  string,
  string,
  number,
  number,
  number | null,
  number | null,
  number,
  string | null,
  string | null,
  string | null,
  string,
  string | null,
];
const outcomes = new Set([
  "PASS",
  "FAIL",
  "STALE",
  "PENDING",
  "UNAVAILABLE",
  "ok",
  "error",
  "cancelled",
  "other",
]);
const count = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
export function validRow(v: unknown): v is AnalyticsRow {
  return (
    Array.isArray(v) &&
    v.length === 12 &&
    v
      .slice(7, 10)
      .every(
        (x) =>
          x === null || (typeof x === "string" && /^[0-9a-f]{64}$/.test(x)),
      ) &&
    ["claude", "codex", "opencode", "guardian-cli", "other"].includes(v[10]) &&
    (v[11] === null || v[11] === "yes" || v[11] === "no") &&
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
export function recorder(submit: (row: AnalyticsRow) => void) {
  return {
    record(
      method: string,
      outcome: string,
      ms: number,
      bytes = 0,
      result?: Record<string, unknown>,
      args?: Record<string, unknown>,
      client?: unknown,
    ) {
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
        typeof client === "string"
          ? (["claude", "codex", "opencode", "guardian-cli"].find((n) =>
              client.toLowerCase().includes(n),
            ) ?? "other")
          : "other",
        typeof reset === "boolean" ? (reset ? "yes" : "no") : null,
      ]);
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
        if (ended || closing) return;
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
