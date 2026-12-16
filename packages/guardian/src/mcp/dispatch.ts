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

type Send = (message: object) => Promise<number>;
import { createTasks } from "./tasks";
interface Options {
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
export function createDispatcher(options: Options) {
  const { send, capabilities } = options;
  const connection: Connection = {
    extensions: record(capabilities?.extensions) ? capabilities.extensions : {},
  };
  const requests = new Map<string | number, AbortController>();
  const tasks = createTasks();
  let stopping = false;
  function stop() {
    tasks.stop();
    stopping = true;
    for (const controller of requests.values()) controller.abort();
  }
  async function invoke(ctx: RequestContext) {
    const { tool, args } = toolCall(ctx);
    const began = options.analytics ? performance.now() : 0;
    const value = await options.request(
      tool.method,
      args.brief ? { ...args, compact: true } : args,
      ctx.signal,
    );
    options.analytics?.record(
      tool.name,
      typeof value.status === "string" ? value.status : "ok",
      performance.now() - began,
      0,
      value,
      args,
      ctx.clientInfo?.name,
    );
    ctx.signal.throwIfAborted();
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
      ...(ctx.version === "2024-11-05" ? {} : { structuredContent: output }),
    };
  }
  async function route(ctx: RequestContext) {
    if (ctx.method.startsWith("tasks/"))
      return (
        (await tasks.handle(ctx, invoke)) ??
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
        return (await tasks.handle(ctx, invoke)) ?? (await invoke(ctx));
      } catch (error) {
        if (error instanceof ToolInputError && ctx.version !== "2024-11-05")
          return {
            isError: true,
            content: [{ type: "text", text: error.message }],
          };
        throw error;
      }
    }
    const result = await options.extension?.(ctx, send);
    if (result) return result;
    throw new RpcError(-32601, "Method not found");
  }
  async function dispatch(line: string, serial = false) {
    let frame: unknown;
    let id: string | number | null = null;
    const fail = (error: RpcError) =>
      send({
        jsonrpc: "2.0",
        id,
        error: {
          code: error.code,
          message: error.message,
          ...(error.data ? { data: error.data } : {}),
        },
      });
    try {
      frame = JSON.parse(line);
    } catch {
      return fail(new RpcError(-32700, "Parse error"));
    }
    if (
      !record(frame) ||
      frame.jsonrpc !== "2.0" ||
      typeof frame.method !== "string"
    )
      return fail(new RpcError(-32600, "Invalid request"));
    if (frame.id === undefined) {
      if (
        frame.method === "notifications/cancelled" &&
        record(frame.params) &&
        requestId(frame.params.requestId)
      )
        requests.get(frame.params.requestId)?.abort();
      options.analytics?.record(frame.method, "ok", 0);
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
      return fail(
        error instanceof RpcError
          ? error
          : new RpcError(-32603, "Request failed"),
      );
    }
    requests.set(ctx.id, controller);
    const began = options.analytics ? performance.now() : 0;
    let outcome = "error",
      bytes = 0;
    const task = route(ctx)
      .then(
        (result) => {
          if (!stopping && !ctx.signal.aborted) {
            const sent = send(encodeResult(ctx, result));
            if (!options.analytics) return sent;
            return sent.then((n) => {
              bytes = n;
              outcome = result.isError ? "error" : "ok";
              return n;
            });
          }
        },
        (error) => {
          if (!stopping && !ctx.signal.aborted)
            return fail(
              error instanceof RpcError
                ? error
                : new RpcError(-32603, String(error)),
            );
        },
      )
      .catch(stop)
      .finally(() => {
        requests.delete(ctx.id);
        options.analytics?.record(
          ctx.method,
          controller.signal.aborted ? "cancelled" : outcome,
          performance.now() - began,
          bytes,
        );
      });
    if (
      serial ||
      ctx.method === "initialize" ||
      ctx.method === "ping" ||
      ctx.method === "tools/list" ||
      ctx.method === "server/discover"
    )
      await task;
  }
  return { dispatch, stop };
}
