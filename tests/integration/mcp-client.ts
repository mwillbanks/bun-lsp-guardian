import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { strict as assert } from "node:assert";

export interface ToolResult {
  status: string;
  generation: number;
  verifiedGeneration: number | null;
  executedFiles: string[];
  passingFiles: number;
  runId: string | number;
  providers: Record<
    string,
    {
      state: string;
      diagnostics: Array<{
        file: string;
        severity: string;
        line: number;
        column: number;
        code: string | number;
        message: string;
      }>;
    }
  >;
  uncoveredLines: Record<string, number[]>;
  [key: string]: unknown;
}

export async function connect(
  root: string,
  // Inside a compiled Guardian test run, execPath is the installed MCP binary,
  // not the Bun interpreter required by the source bridge and its children.
  command: string[] = [
    process.env.BUN_BE_BUN === "1" ? "bun" : process.execPath,
    join(import.meta.dir, "../../packages/guardian/mcp-lsp-bridge.ts"),
  ],
  env = process.env,
) {
  const child = Bun.spawn(command, {
    cwd: root,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const errors = new Response(child.stderr).text();
  const pending = new Map<
    number,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();
  let sequence = 0;
  let failure: Error | undefined;
  function fail(error: Error) {
    failure = error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  }
  const lines = createInterface({ input: Readable.from(child.stdout) });
  lines.on("line", (line) => {
    try {
      const { id, result, error } = JSON.parse(line);
      const request = pending.get(id);
      if (!request) return;
      pending.delete(id);
      if (error) request.reject(new Error(JSON.stringify(error)));
      else request.resolve(result);
    } catch {
      fail(new Error("Malformed MCP output: " + line));
    }
  });
  lines.on("close", () => fail(new Error("Unexpected MCP EOF")));
  function send(message: object) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
    void child.stdin.flush();
  }
  async function request(method: string, params: object) {
    if (failure) throw failure;
    const id = ++sequence;
    const deadline = setTimeout(
      () => pending.get(id)?.reject(new Error(method + " timed out")),
      90_000,
    );
    try {
      return await new Promise<unknown>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        send({ id, method, params });
      });
    } finally {
      clearTimeout(deadline);
      pending.delete(id);
    }
  }
  async function close() {
    const deadline = setTimeout(() => child.kill("SIGKILL"), 5000);
    try {
      if (child.exitCode === null) void child.stdin.end();
      const code = await child.exited;
      assert.equal(code, 0, "Bridge exit " + code + ": " + (await errors));
    } finally {
      clearTimeout(deadline);
      lines.close();
    }
  }
  try {
    const init = await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "qualification", version: "1" },
    });
    assert.ok(init && typeof init === "object" && "protocolVersion" in init);
    send({ method: "notifications/initialized" });
    const list = (await request("tools/list", {})) as {
      tools: { name: string }[];
    };
    for (const name of ["get_status", "force_run", "get_coverage"])
      assert.ok(list.tools.some((tool) => tool.name === name));
  } catch (error) {
    // Cleanup must not replace the initialization error with an exit assertion.
    await close().catch(() => {});
    throw error;
  }
  async function call(name: string, args: object = {}): Promise<ToolResult> {
    const reply = (await request("tools/call", { name, arguments: args })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    if (reply.isError) throw new Error(reply.content[0].text);
    return JSON.parse(reply.content[0].text);
  }
  function cancellable(name: string, args: object = {}) {
    const result = call(name, args);
    const requestId = sequence;
    return {
      result,
      cancel() {
        send({ method: "notifications/cancelled", params: { requestId } });
        pending.get(requestId)?.reject(Error("Cancelled by client"));
      },
    };
  }
  return {
    call,
    cancellable,
    close,
    pid: child.pid,
    request,
    peakRss: () => child.resourceUsage()?.maxRSS,
  };
}
