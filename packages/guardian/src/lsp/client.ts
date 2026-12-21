import { pathToFileURL } from "node:url";
import { childEnvironment } from "../runtime";
import { now, remaining } from "../deadline";
import { orderedWriter } from "../transport";

export function frame(message: unknown) {
  const body = Buffer.from(JSON.stringify(message));
  return Buffer.concat([
    Buffer.from("Content-Length: " + body.length + "\r\n\r\n"),
    body,
  ]);
}

export class Frames {
  private bytes = Buffer.alloc(0);

  *push(chunk: Uint8Array) {
    this.bytes = Buffer.concat([this.bytes, chunk]);
    while (this.bytes.length) {
      const boundary = this.bytes.indexOf("\r\n\r\n");
      if (boundary < 0 && this.bytes.length <= 8192) return;
      if (boundary < 0 || boundary > 8192) throw Error("Invalid LSP header");
      const lengths = this.bytes
        .toString("ascii", 0, boundary)
        .split("\r\n")
        .filter((line) => /^content-length:/i.test(line));
      const length = Number(
        /^content-length:\s*(\d+)$/i.exec(lengths[0] ?? "")?.[1],
      );
      if (
        lengths.length !== 1 ||
        !Number.isSafeInteger(length) ||
        length < 2 ||
        length > 64 * 1024 * 1024
      )
        throw Error("Invalid LSP Content-Length");
      const end = boundary + 4 + length;
      if (end > this.bytes.length) return;
      const body = this.bytes.subarray(boundary + 4, end);
      this.bytes = this.bytes.subarray(end);
      const message = JSON.parse(
        new TextDecoder("utf8", { fatal: true }).decode(body),
      );
      if (message?.jsonrpc !== "2.0") throw Error("Invalid JSON-RPC envelope");
      yield message;
    }
  }
}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

export class Session {
  private child: Bun.Subprocess<"pipe", "pipe", "pipe">;
  private output = orderedWriter<object>(
    async (payload) => {
      this.child.stdin.write(frame({ jsonrpc: "2.0", ...payload }));
      await this.child.stdin.flush();
    },
    (error) => this.close(String(error)),
  );
  get exited() {
    return this.child.exited;
  }
  private pending = new Map<number, Pending>();
  private nextId = 1;
  private stderr = "";
  closed = false;

  constructor(
    private command: string[],
    private cwd = process.cwd(),
    private onInvalidate?: (file?: string, affectedFiles?: string[]) => void,
    private onClose?: () => void,
  ) {
    const env = childEnvironment();
    this.child = Bun.spawn(command, {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env,
      cwd,
    });
    void this.readErrors();
    void this.read();
    void this.child.exited.then((code) =>
      this.close("provider exited: " + code),
    );
  }

  private async readErrors() {
    try {
      for await (const chunk of this.child.stderr)
        this.stderr = (this.stderr + Buffer.from(chunk).toString()).slice(
          -2048,
        );
    } catch (error) {
      this.stderr = String(error);
    }
  }

  private async read() {
    const frames = new Frames();
    try {
      for await (const chunk of this.child.stdout) {
        for (const message of frames.push(chunk)) {
          if (message.method) {
            if (
              message.method === "guardian/invalidated" &&
              message.id === undefined
            )
              this.onInvalidate?.(
                message.params?.file,
                message.params?.affectedFiles,
              );
            if (message.id !== undefined)
              this.send({
                id: message.id,
                error: { code: -32601, message: "Unsupported client method" },
              });
            continue;
          }
          const pending = this.pending.get(message.id);
          if (!pending) continue;
          this.pending.delete(message.id);
          if (message.error || !("result" in message))
            pending.reject(
              Error(message.error?.message ?? "Missing RPC result"),
            );
          else pending.resolve(message.result);
        }
      }
      this.close("provider exited or closed stdout");
    } catch (error) {
      this.close(String(error));
    }
  }

  private send(payload: object) {
    void this.output.send(payload);
  }

  request<T>(
    method: string,
    params: object = {},
    timeout = 60_000,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (this.closed) return Promise.reject(Error("Provider closed"));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(
        () => this.close(method + " timed out"),
        timeout,
      );
      const cancel = () => {
        this.send({ method: "$/cancelRequest", params: { id } });
        // The type worker awaits a native API and cannot read messages mid-check.
        if (method === "guardian/check" || method === "initialize")
          this.close("cancelled");
      };
      signal?.addEventListener("abort", cancel, { once: true });
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      };
      this.pending.set(id, {
        resolve(value) {
          cleanup();
          resolve(value as T);
        },
        reject(error) {
          cleanup();
          reject(error);
        },
      });
      this.send({ id, method, params });
    });
  }

  async initialize(timeout = 5000, signal?: AbortSignal) {
    const result = await this.request<{ capabilities: object }>(
      "initialize",
      {
        processId: process.pid,
        rootUri: pathToFileURL(process.cwd()).href,
        capabilities: {},
      },
      timeout,
      signal,
    );
    if (!result?.capabilities) throw Error("Invalid initialize response");
    this.send({ method: "initialized", params: {} });
  }

  close(reason = "shutdown") {
    if (this.closed) return;
    this.closed = true;
    this.output.close();
    const error = Error(
      this.command[0] +
        " in " +
        this.cwd +
        ": " +
        reason.slice(0, 2048) +
        " " +
        this.stderr,
    );
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.child.kill();
    this.onClose?.();
  }
}

// A lost reply must not replay a potentially completed test run.
export class Provider {
  onInvalidate?: (file?: string, affectedFiles?: string[]) => void;
  onDisconnect?: () => void;
  private session?: Session;
  private initialized?: Promise<void>;
  private failures = 0;
  private retryAt = 0;

  constructor(private command: string[] | (() => string[])) {}

  get exited() {
    return this.session?.exited;
  }
  get active() {
    return !!this.session && !this.session.closed;
  }

  async request<T>(
    method: string,
    params: object = {},
    signal?: AbortSignal,
    deadline = Infinity,
  ) {
    signal?.throwIfAborted();
    if (!this.session || this.session.closed) {
      if (performance.now() < this.retryAt) throw Error("Provider restarting");
      try {
        remaining(deadline, 5000);
        const session: Session = new Session(
          typeof this.command === "function" ? this.command() : this.command,
          process.cwd(),
          (file, affected) => {
            if (session === this.session && !session.closed)
              this.onInvalidate?.(file, affected);
          },
          () => {
            if (session === this.session) this.onDisconnect?.();
          },
        );
        this.session = session;
        this.initialized = session
          .initialize(remaining(deadline, 5000), signal)
          .catch((error) => {
            if (this.session === session) {
              this.retryAt =
                performance.now() + Math.min(2000, 50 * 2 ** this.failures++);
              session.close();
            }
            throw error;
          });
      } catch (error) {
        this.session?.close();
        this.retryAt =
          performance.now() + Math.min(2000, 50 * 2 ** this.failures++);
        throw error;
      }
    }
    const session = this.session;
    await this.initialized;
    const timeout = remaining(deadline, 60_000);
    const result = await session.request<T>(
      method,
      method.startsWith("bunTest/")
        ? { ...params, deadline: now() + timeout }
        : params,
      timeout,
      signal,
    );
    signal?.throwIfAborted();
    if (session !== this.session || session.closed)
      throw Error("Provider closed");
    this.failures = 0;
    return result;
  }

  close() {
    this.session?.close();
  }
}
