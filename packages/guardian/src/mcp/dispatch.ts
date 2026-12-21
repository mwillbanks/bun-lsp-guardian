import { catalog, toolCall, ToolInputError } from "./capabilities";
import {
  decodeRequest,
  encodeResult,
  record,
  requestId,
  RpcError,
  serverInfo,
  supportedVersions,
  type Connection,
  type Fields,
  type RequestContext,
} from "./protocol";

import { createTasks } from "./tasks";
import {
  telemetryContext,
  verificationOutcome,
  type TelemetryBuild,
  type TelemetryContext,
  type TelemetryReason,
} from "./telemetry";
type Send = (message: object) => Promise<number>;
interface Options {
  build?: TelemetryBuild;
  analytics?: ReturnType<typeof import("./telemetry").recorder>;
  send: Send;
  initialize(): Promise<unknown> | undefined;
  request(method: string, args: Fields, signal: AbortSignal): Promise<Fields>;
  compact(value: Fields, args: Fields, modern: boolean): Fields;
  capabilities?: Fields;
  legacyCapabilities?: Fields;
  extension?(ctx: RequestContext, send: Send): Promise<Fields | undefined>;
  format?(ctx: RequestContext, value: Fields, args: Fields): Fields | undefined;
}
const cache = { ttlMs: 0, cacheScope: "private" };
const discovery = new Set([
  "initialize",
  "server/discover",
  "tools/list",
  "resources/list",
  "resources/templates/list",
  "events/list",
  "skills/list",
]);
const errorReasons: Partial<Record<number, TelemetryReason>> = {
  [-32700]: "invalid-json",
  [-32600]: "invalid-request",
  [-32602]: "invalid-params",
  [-32022]: "unsupported-protocol",
  [-32601]: "unknown-method",
};

interface ActiveRequest {
  controller: AbortController;
  context?: TelemetryContext;
  disconnect(): void;
  abortReason?: "cancelled" | "disconnected";
}

export function createDispatcher(options: Options) {
  const { send, capabilities, analytics, build = "source" } = options;
  const connection: Connection = {
    extensions: record(capabilities?.extensions) ? capabilities.extensions : {},
  };
  const requests = new Map<string | number, ActiveRequest>();
  const tasks = createTasks();
  const outstandingDeliveries = new Set<() => void>();
  let stopping = false;
  async function observeDelivery(
    message: object,
    report: (bytes: number | null) => void,
  ) {
    let reported = false;
    function complete(bytes: number | null) {
      if (reported) return;
      reported = true;
      report(bytes);
    }
    const disconnected = () => complete(null);
    if (stopping) {
      disconnected();
      return 0;
    }
    outstandingDeliveries.add(disconnected);
    try {
      const bytes = await send(message);
      complete(bytes);
      return bytes;
    } catch (error) {
      disconnected();
      throw error;
    } finally {
      outstandingDeliveries.delete(disconnected);
    }
  }
  function stop() {
    if (stopping) return;
    stopping = true;
    tasks.stop();
    for (const state of requests.values()) {
      state.abortReason ??= "disconnected";
      state.controller.abort();
      state.disconnect();
    }
    requests.clear();
    // Report writes released by transport shutdown before the analytics writer closes.
    for (const disconnected of outstandingDeliveries) disconnected();
    outstandingDeliveries.clear();
  }
  async function invoke(ctx: RequestContext, state: ActiveRequest) {
    const { tool, args } = toolCall(ctx);
    const { context } = state;
    const began = context ? performance.now() : 0;
    let value: Fields;
    try {
      value = await options.request(
        tool.method,
        args.brief ? { ...args, compact: true } : args,
        ctx.signal,
      );
      ctx.signal.throwIfAborted();
    } catch (error) {
      if (context) {
        const reason = ctx.signal.aborted
          ? (state.abortReason ?? "cancelled")
          : "internal";
        analytics?.recordEvent({
          context,
          stage: "execution",
          method: tool.name,
          outcome: reason === "cancelled" ? "cancelled" : "error",
          reason,
          ms: performance.now() - began,
        });
      }
      throw error;
    }
    if (context) {
      const status = value.status;
      const verdict =
        tool.name !== "get_details" && verificationOutcome(status);
      const verified =
        verdict &&
        (status === "PASS" || status === "FAIL") &&
        typeof value.verifiedGeneration === "number" &&
        value.verifiedGeneration === value.generation;
      analytics?.recordEvent({
        context,
        stage: verdict ? "verification" : "execution",
        method: tool.name,
        outcome: verdict ? status : "ok",
        reason: verified ? "verified" : verdict ? "verdict" : "completed",
        ms: performance.now() - began,
        result: value,
        args,
      });
    }
    const formatted = options.format?.(ctx, value, args);
    if (formatted) return formatted;
    let output = value;
    if (tool.name === "get_details") {
      if (typeof value.text !== "string")
        throw new ToolInputError(-32602, "Unknown or expired detail ID");
      output = JSON.parse(value.text);
    } else if ((args.compact || args.brief) && value.id)
      output = options.compact(value, args, ctx.modern);
    if (!record(output)) throw new RpcError(-32603, "Invalid tool result");
    return {
      content: [{ type: "text", text: JSON.stringify(output) }],
      ...(ctx.version === "2024-11-05" || ctx.version === "2025-03-26"
        ? {}
        : { structuredContent: output }),
    };
  }
  async function route(ctx: RequestContext, state: ActiveRequest) {
    const execute = (request: RequestContext) => invoke(request, state);
    if (ctx.method.startsWith("tasks/"))
      return (
        (await tasks.handle(ctx, execute)) ??
        Promise.reject(new RpcError(-32601, "Method not found"))
      );
    if (ctx.method === "initialize" && !ctx.modern) {
      await options.initialize();
      connection.version = ctx.version;
      connection.capabilities = ctx.clientCapabilities;
      connection.clientInfo = ctx.clientInfo;
      return {
        protocolVersion: ctx.version,
        capabilities: { tools: {}, ...options.legacyCapabilities },
        serverInfo,
      };
    }
    if (ctx.method === "server/discover")
      return {
        ...cache,
        supportedVersions,
        capabilities: { tools: {}, ...capabilities },
      };
    if (ctx.method === "ping") return {};
    if (ctx.method === "tools/list") {
      if (ctx.params.cursor !== undefined)
        throw new RpcError(-32602, "Invalid cursor");
      return { tools: catalog(ctx), ...(ctx.modern ? cache : {}) };
    }
    if (ctx.method === "tools/call") {
      try {
        return (await tasks.handle(ctx, execute)) ?? (await execute(ctx));
      } catch (error) {
        if (
          error instanceof ToolInputError &&
          ctx.version !== "2024-11-05" &&
          ctx.version !== "2025-03-26"
        )
          return {
            isError: true,
            content: [{ type: "text", text: error.message }],
          };
        throw error;
      }
    }
    const { context } = state;
    const emit: Send = context
      ? async (message) => {
          if (!("method" in message) || typeof message.method !== "string")
            return send(message);
          const method = message.method;
          const began = performance.now();
          return observeDelivery(message, (bytes) => {
            analytics?.recordEvent({
              context,
              stage: "notification",
              method,
              outcome: bytes === null ? "error" : "ok",
              reason: bytes === null ? "disconnected" : "completed",
              ms: performance.now() - began,
              bytes: bytes ?? 0,
            });
          });
        }
      : send;
    const result = await options.extension?.(ctx, emit);
    if (result) return result;
    throw new RpcError(-32601, "Method not found");
  }
  async function dispatch(line: string, serial = false) {
    if (stopping) return;
    const began = analytics ? performance.now() : 0;
    let frame: unknown;
    let id: string | number | null = null;
    let method = "other";
    const errorFrame = (error: RpcError) => ({
      jsonrpc: "2.0",
      id,
      error: {
        code: error.code,
        message: error.message,
        ...(error.data ? { data: error.data } : {}),
      },
    });
    const connectionContext = () =>
      analytics &&
      telemetryContext(connection.clientInfo?.name, connection.version, build);
    async function reject(error: RpcError) {
      const context = connectionContext();
      function report(reason: TelemetryReason, bytes = 0) {
        if (!context) return;
        analytics?.recordEvent({
          context,
          method,
          stage: "transport",
          outcome: "error",
          reason,
          ms: performance.now() - began,
          bytes,
        });
      }
      const deliver = async () => {
        const message = errorFrame(error);
        try {
          if (context)
            await observeDelivery(message, (bytes) => {
              report(errorReasons[error.code] ?? "internal", bytes ?? 0);
              if (bytes === null) report("disconnected");
            });
          else await send(message);
        } catch {
          stop();
        }
      };
      if (serial) await deliver();
      else void deliver();
    }
    try {
      frame = JSON.parse(line);
    } catch {
      return reject(new RpcError(-32700, "Parse error"));
    }
    if (record(frame) && typeof frame.method === "string")
      method = frame.method;
    if (
      !record(frame) ||
      frame.jsonrpc !== "2.0" ||
      typeof frame.method !== "string"
    )
      return reject(new RpcError(-32600, "Invalid request"));
    if (frame.id === undefined) {
      const target =
        frame.method === "notifications/cancelled" &&
        record(frame.params) &&
        requestId(frame.params.requestId)
          ? requests.get(frame.params.requestId)
          : undefined;
      const cancelled = target && !target.controller.signal.aborted;
      if (cancelled) {
        target.abortReason = "cancelled";
        target.controller.abort();
      }
      const context = target?.context ?? connectionContext();
      if (context)
        analytics?.recordEvent({
          context,
          method,
          stage: "notification",
          outcome: cancelled ? "cancelled" : "ok",
          reason: cancelled ? "cancelled" : "completed",
          ms: performance.now() - began,
        });
      return;
    }
    if (requestId(frame.id)) id = frame.id;
    const controller = new AbortController();
    let ctx: RequestContext;
    try {
      ctx = decodeRequest(frame, connection, controller.signal);
      if (requests.has(ctx.id))
        throw new RpcError(-32600, "Duplicate request ID");
    } catch (error) {
      return reject(
        error instanceof RpcError
          ? error
          : new RpcError(-32603, "Request failed"),
      );
    }
    const context =
      analytics && telemetryContext(ctx.clientInfo?.name, ctx.version, build);
    let finished = false;
    let rejection: TelemetryReason | undefined;
    function report(outcome: string, reason: TelemetryReason, bytes: number) {
      if (!context) return;
      analytics?.recordEvent({
        context,
        method,
        outcome,
        reason,
        bytes,
        stage:
          reason === "disconnected" || !discovery.has(method)
            ? "transport"
            : "discovery",
        ms: performance.now() - began,
      });
    }
    function complete(outcome: string, reason: TelemetryReason, bytes = 0) {
      if (finished) return;
      finished = true;
      if (reason === "disconnected" && rejection) report("error", rejection, 0);
      report(outcome, reason, bytes);
    }
    const state: ActiveRequest = {
      controller,
      context,
      disconnect() {
        if (state.abortReason === "cancelled")
          complete("cancelled", "cancelled");
        else complete("error", "disconnected");
      },
    };
    requests.set(ctx.id, state);
    async function respond(
      message: object,
      outcome: string,
      reason: TelemetryReason,
    ) {
      if (ctx.signal.aborted) return state.disconnect();
      if (outcome === "error") rejection = reason;
      try {
        const bytes = await send(message);
        if (ctx.signal.aborted) state.disconnect();
        else complete(outcome, reason, bytes);
      } catch {
        complete("error", "disconnected");
        stop();
      }
    }
    const routed = route(ctx, state);
    const task = routed
      .then(
        (result) =>
          respond(
            encodeResult(ctx, result),
            result.isError ? "error" : "ok",
            result.isError ? "tool-error" : "completed",
          ),
        (error) => {
          const failure =
            error instanceof RpcError
              ? error
              : new RpcError(-32603, String(error));
          return respond(
            errorFrame(failure),
            "error",
            errorReasons[failure.code] ?? "internal",
          );
        },
      )
      .catch(stop)
      .finally(() => requests.delete(ctx.id));
    // Initialization changes the connection. Later frames need that state,
    // not the completion of the output write, which can stall indefinitely.
    if (serial) await task;
    else if (ctx.method === "initialize") await routed.catch(() => {});
  }
  return { dispatch, stop };
}
