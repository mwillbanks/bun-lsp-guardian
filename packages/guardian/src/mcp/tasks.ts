import { record, RpcError, type Fields, type RequestContext } from "./protocol";

// https://github.com/modelcontextprotocol/ext-tasks/blob/main/schema/2026-07-28/schema.ts
export const taskExtension = "io.modelcontextprotocol/tasks";
export const taskCapabilities = {};
const ttlMs = 300_000;
type Invoke = (ctx: RequestContext) => Promise<Fields>;
type Schedule = (callback: () => void, delay: number) => () => void;
const scheduleTimer: Schedule = (callback, delay) => {
  const timer = setTimeout(callback, delay);
  timer.unref();
  return () => clearTimeout(timer);
};

// Each stdio bridge owns its handles. A new bridge cannot resume another bridge's work.
export function createTasks({
  now = Date.now,
  schedule = scheduleTimer,
}: { now?: () => number; schedule?: Schedule } = {}) {
  const entries = new Map<
    string,
    { view: Fields; expires: number; dispose: () => void; abort: () => void }
  >();
  let pending = 0;
  let stopped = false;
  async function handle(
    ctx: RequestContext,
    invoke: Invoke,
  ): Promise<Fields | undefined> {
    if (!ctx.modern || !Object.hasOwn(ctx.extensions, taskExtension)) return;
    const { method, params } = ctx;
    if (
      method === "tasks/get" ||
      method === "tasks/cancel" ||
      method === "tasks/update"
    ) {
      const id = params.taskId;
      const entry = typeof id === "string" ? entries.get(id) : undefined;
      if (!entry || now() >= entry.expires) {
        entry?.dispose();
        throw new RpcError(-32602, "Unknown or expired task");
      }
      if (method === "tasks/get")
        return { ...entry.view, resultType: "complete" };
      if (method === "tasks/update")
        throw new RpcError(-32602, "Task has no outstanding input requests");
      if (entry.view.status !== "working")
        throw new RpcError(-32602, "Task already finished");
      entry.view.status = "cancelled";
      entry.view.lastUpdatedAt = new Date(now()).toISOString();
      entry.abort();
      return { resultType: "complete" };
    }
    if (method !== "tools/call" || stopped || entries.size + pending >= 32)
      return;
    if (params.name !== "force_run" && params.name !== "get_coverage") return;
    if (
      record(params.arguments) &&
      Array.isArray(params.arguments.files) &&
      params.arguments.files.length
    )
      return;
    ctx.signal.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort();
    ctx.signal.addEventListener("abort", abort, { once: true });
    const slow = Promise.withResolvers<undefined>();
    const clear = schedule(() => slow.resolve(undefined), 500);
    pending++;
    try {
      const work = invoke({ ...ctx, signal: controller.signal });
      const immediate = await Promise.race([work, slow.promise]);
      ctx.signal.throwIfAborted();
      if (immediate) return immediate;
      if (stopped) {
        abort();
        return await work;
      }
      const taskId = crypto.randomUUID();
      const start = now();
      const createdAt = new Date(start).toISOString();
      const view: Fields = {
        taskId,
        status: "working",
        createdAt,
        lastUpdatedAt: createdAt,
        ttlMs,
        pollIntervalMs: 1000,
      };
      function dispose() {
        entries.delete(taskId);
        cancelExpiry();
        abort();
      }
      const cancelExpiry = schedule(dispose, ttlMs);
      entries.set(taskId, { view, expires: start + ttlMs, dispose, abort });
      function finish(fields: Fields) {
        if (view.status === "working" && entries.has(taskId))
          Object.assign(view, fields, {
            lastUpdatedAt: new Date(now()).toISOString(),
          });
      }
      void work.then(
        (result) =>
          finish({
            status: "completed",
            result: { resultType: "complete", ...result },
          }),
        (error: unknown) =>
          finish({
            status: "failed",
            error:
              error instanceof RpcError
                ? { code: error.code, message: error.message }
                : { code: -32603, message: "Verification failed" },
          }),
      );
      return { ...view, resultType: "task" };
    } finally {
      pending--;
      clear();
      ctx.signal.removeEventListener("abort", abort);
    }
  }
  function stop() {
    stopped = true;
    for (const entry of entries.values()) entry.dispose();
  }
  return { handle, stop };
}
