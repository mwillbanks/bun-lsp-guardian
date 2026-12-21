import type { Writable } from "node:stream";

export function writeChunk(stream: Writable, bytes: Uint8Array | string) {
  return new Promise<number>((resolve, reject) => {
    if (stream.destroyed || !stream.writable) {
      reject(Object.assign(Error("Output closed"), { code: "EPIPE" }));
      return;
    }
    stream.write(bytes, (error) =>
      error ? reject(error) : resolve(Buffer.byteLength(bytes)),
    );
  });
}

// One write at a time, including notifications and error replies. A closed
// endpoint releases waiting producers even if the last write never settles.
export function orderedWriter<T>(
  write: (value: T) => number | void | Promise<number | void>,
  fail: (error: unknown) => void,
) {
  const pending = new Set<{ value: T; resolve: (bytes: number) => void }>();
  let closed = false;
  function close() {
    closed = true;
    for (const item of pending) item.resolve(0);
    pending.clear();
  }
  async function drain() {
    try {
      for (const item of pending) {
        const bytes = await write(item.value);
        pending.delete(item);
        item.resolve(bytes ?? 0);
      }
    } catch (error) {
      if (closed) return;
      close();
      fail(error);
    }
  }
  function send(value: T) {
    if (closed) return Promise.resolve(0);
    return new Promise<number>((resolve) => {
      pending.add({ value, resolve });
      if (pending.size === 1) void drain();
    });
  }
  return { send, close };
}

export function reportTransportError(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (
    code !== "EPIPE" &&
    code !== "ECONNRESET" &&
    code !== "ERR_STREAM_DESTROYED"
  )
    console.error(error);
}

// A failed output must interrupt a blocked read. Remove each abort handler as
// the read completes instead of racing every chunk against one retained promise.
export async function* readInput(
  input: AsyncIterable<Uint8Array>,
  signal: AbortSignal,
) {
  const reader =
    input instanceof ReadableStream ? input.getReader() : undefined;
  const iterator = reader ? undefined : input[Symbol.asyncIterator]();
  let complete = false;
  try {
    while (!signal.aborted) {
      const end = Promise.withResolvers<undefined>();
      const stop = () => end.resolve(undefined);
      signal.addEventListener("abort", stop, { once: true });
      const next = await Promise.race([
        reader ? reader.read() : iterator!.next(),
        end.promise,
      ]).finally(() => signal.removeEventListener("abort", stop));
      if (next?.done) complete = true;
      if (!next || next.done || signal.aborted) break;
      yield next.value;
    }
  } finally {
    if (!complete) {
      if (reader) void reader.cancel().catch(reportTransportError);
      else void iterator?.return?.().catch(reportTransportError);
    }
    reader?.releaseLock();
  }
}

export function watchOutput(stop: () => void, fail: (error: unknown) => void) {
  process.stdout.once("close", stop);
  process.stdout.on("error", fail);
  if (process.stdout.destroyed || !process.stdout.writable) stop();
  return () => {
    process.stdout.off("close", stop);
    process.stdout.off("error", fail);
  };
}
