// Epoch-based deadlines cross process boundaries. Keep each inner timeout
// strictly inside its caller so termination and evidence can travel back.
export const now = () => performance.timeOrigin + performance.now();

export function remaining(
  deadline: number,
  maximum: number,
  current = now(),
  margin = 1000,
) {
  const budget = Math.floor(Math.min(maximum, deadline - current - margin));
  if (!Number.isFinite(budget) || budget <= 0)
    throw Error("Guardian deadline exhausted before execution");
  return budget;
}

function scheduleTimeout(callback: () => void, ms: number) {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
}

async function readPipe(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  limit?: number,
) {
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return text + decoder.decode();
    text += decoder.decode(value, { stream: true });
    if (limit !== undefined) text = text.slice(-limit);
  }
}

interface PipedProcess {
  kill(signal: "SIGKILL"): void;
  exitCode: number | null;
  signalCode: string | number | null;
  exited: Promise<number>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
}

// A descendant may keep the pipes open after its parent exits. Cancel the
// local readers even then, without awaiting acknowledgement from the writer.
export async function guardProcess(
  child: PipedProcess,
  timeout: number,
  signal?: AbortSignal,
  {
    schedule = scheduleTimeout,
    stdoutLimit = 16384,
  }: { schedule?: typeof scheduleTimeout; stdoutLimit?: number } = {},
) {
  const out = child.stdout.getReader(),
    err = child.stderr.getReader();
  let termination: "timeout" | "cancelled" | undefined;
  function stop(reason: "timeout" | "cancelled") {
    if (termination) return;
    termination = reason;
    void out.cancel().catch(() => {});
    void err.cancel().catch(() => {});
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
  }
  const abort = () => stop("cancelled");
  const clear = schedule(() => stop("timeout"), timeout);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    if (signal?.aborted) abort();
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      readPipe(out, stdoutLimit),
      readPipe(err, 16384),
    ]);
    return {
      exitCode,
      stdout,
      stderr,
      termination:
        termination ?? (child.signalCode ? ("external" as const) : undefined),
    };
  } catch (error) {
    stop("cancelled");
    await child.exited;
    throw error;
  } finally {
    clear();
    signal?.removeEventListener("abort", abort);
    out.releaseLock();
    err.releaseLock();
  }
}
