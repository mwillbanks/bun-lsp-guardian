import type { InterestFilter } from "../verification/interests";
import { eventType, Journal, occurrence, subscription } from "./events";
import { record, RpcError, type Fields, type RequestContext } from "./protocol";

type Send = (frame: object) => Promise<number>;
type Update = NonNullable<ReturnType<Journal["append"]>>;
interface Options {
  start(
    auto?: InterestFilter,
    signal?: AbortSignal,
  ): Promise<unknown> | undefined;
  accepts(uri: string): boolean;
  matches?(uri: string, result: Fields, files: string[]): boolean;
  now?(): number;
  schedule?(callback: () => void, ms: number): () => void;
}
function schedule(callback: () => void, ms: number) {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
}
function invalid(): never {
  throw new RpcError(-32602, "Invalid subscription");
}
export function createStreams(options: Options) {
  let journal = new Journal(options.now ?? Date.now);
  const legacy = new Map<string, Send>();
  let lifetime: AbortController | undefined;
  function remove(target: string) {
    legacy.delete(target);
    if (!legacy.size) {
      lifetime?.abort();
      lifetime = undefined;
    }
  }
  const listeners = new Set<
    (update: Update, result: Fields, files: string[]) => void
  >();
  const stops = new Set<() => void>();
  const disconnects = new Set<() => void>();
  function uri(value: unknown) {
    if (typeof value !== "string" || !options.accepts(value)) invalid();
    return value;
  }
  function applies(target: string, result: Fields, files: string[]) {
    return options.matches?.(target, result, files) ?? true;
  }
  function publish(result: Fields, files: string[]) {
    if (result.transition === "gap" && !result.ownerId) {
      journal = new Journal(options.now ?? Date.now);
      for (const [target, send] of legacy) {
        applies(target, result, []);
        void send({
          jsonrpc: "2.0",
          method: "notifications/resources/updated",
          params: { uri: target },
        }).catch(() => undefined);
        remove(target);
      }
      for (const disconnect of disconnects) disconnect();
      return;
    }
    const update = journal.append(result, files);
    if (!update) return;
    for (const [target, send] of legacy) {
      if (
        applies(target, update.gap ? { transition: "gap" } : result, files) ||
        update.gap
      )
        void send({
          jsonrpc: "2.0",
          method: "notifications/resources/updated",
          params: { uri: target },
        }).catch(() => remove(target));
    }
    for (const listener of listeners) listener(update, result, files);
  }
  async function extension(ctx: RequestContext, send: Send) {
    const { params, signal, method, modern } = ctx;
    signal.throwIfAborted();
    if (!modern) {
      if (
        method !== "resources/subscribe" &&
        method !== "resources/unsubscribe"
      )
        return;
      const target = uri(params.uri);
      if (method === "resources/unsubscribe") remove(target);
      else {
        legacy.set(target, send);
        try {
          if (!lifetime) {
            lifetime = new AbortController();
            await options.start(undefined, lifetime.signal);
          }
        } catch (error) {
          remove(target);
          throw error;
        }
      }
      return {};
    }
    if (method === "events/list") {
      if (params.cursor !== undefined) invalid();
      return { events: [eventType] };
    }
    if (method !== "subscriptions/listen" && method !== "events/stream") return;
    const filter =
      method === "events/stream" ? subscription(params) : undefined;
    const targets = new Set<string>();
    if (!filter) {
      const n = params.notifications;
      if (!record(n)) invalid();
      for (const key of [
        "toolsListChanged",
        "promptsListChanged",
        "resourcesListChanged",
        "eventsListChanged",
      ])
        if (key in n && typeof n[key] !== "boolean") invalid();
      if (n.resourceSubscriptions !== undefined) {
        if (
          !Array.isArray(n.resourceSubscriptions) ||
          n.resourceSubscriptions.length > 64
        )
          invalid();
        for (const value of n.resourceSubscriptions) targets.add(uri(value));
      }
    }
    const meta = { "io.modelcontextprotocol/subscriptionId": ctx.id };
    const streamLifetime = new AbortController();
    const done = Promise.withResolvers<void>();
    let cancelTimer: (() => void) | undefined;
    let closed = false;
    let pending = 0;
    let tail = Promise.resolve();
    function disconnect() {
      for (const uri of targets) applies(uri, { transition: "gap" }, []);
      done.reject(
        new RpcError(
          -32603,
          "Guardian owner disconnected; resubscribe and read current evidence",
        ),
      );
      stop();
    }
    function stop() {
      if (closed) return;
      closed = true;
      streamLifetime.abort();
      cancelTimer?.();
      listeners.delete(update);
      stops.delete(stop);
      disconnects.delete(disconnect);
      signal.removeEventListener("abort", stop);
      done.resolve();
    }
    function notify(name: string, body: Fields) {
      if (closed) return;
      if (++pending > 256) {
        stop();
        return;
      }
      tail = tail
        .then(async () => {
          if (!closed)
            await send({
              jsonrpc: "2.0",
              method: "notifications/" + name,
              params: { ...body, _meta: meta },
            });
          pending--;
        })
        .catch(stop);
      if (filter) {
        cancelTimer?.();
        cancelTimer = (options.schedule ?? schedule)(
          () => notify("events/heartbeat", { cursor: journal.cursor }),
          filter.heartbeatMs,
        );
      }
    }
    function deliver(entry: Update["entry"]) {
      if (!filter) return;
      const event = occurrence(entry, filter);
      if (event) notify("events/event", event);
    }
    function update(
      { entry, gap, initial }: Update,
      result: Fields,
      files: string[],
    ) {
      if (filter) {
        if (gap)
          notify("events/active", {
            cursor: initial,
            truncated: true,
            heartbeatMs: filter.heartbeatMs,
          });
        deliver(entry);
      } else
        for (const target of targets)
          if (
            applies(target, gap ? { transition: "gap" } : result, files) ||
            gap
          )
            notify("resources/updated", { uri: target });
    }
    signal.addEventListener("abort", stop, { once: true });
    stops.add(stop);
    disconnects.add(disconnect);
    listeners.add(update);
    try {
      if (filter) {
        const { entries, ...position } = journal.resume(filter);
        notify("events/active", {
          ...position,
          heartbeatMs: filter.heartbeatMs,
        });
        for (const entry of entries) deliver(entry);
      } else
        notify("subscriptions/acknowledged", {
          notifications: targets.size
            ? { resourceSubscriptions: [...targets] }
            : {},
        });
      if (filter || targets.size) {
        const start = options.start(filter?.auto, streamLifetime.signal);
        if (start) void start.catch((error) => done.reject(error));
      }
      await done.promise;
      return { _meta: meta };
    } finally {
      stop();
    }
  }
  function close() {
    for (const stop of stops) stop();
    lifetime?.abort();
    legacy.clear();
  }
  return { extension, publish, close };
}
