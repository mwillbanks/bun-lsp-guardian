// Benchmark-only MCP boundary. Never pass actor-supplied methods or unvalidated arguments to the bridge.
import { createInterface } from "node:readline";
import { dirname, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { connect } from "../../tests/integration/mcp-client";
import { target } from "./workloads";

export const scope = { scope: "affected", files: [target], compact: true };
export const disabled = [
  "shell_tool",
  "unified_exec",
  "multi_agent",
  "multi_agent_v2",
  "apps",
  "plugins",
  "computer_use",
  "image_generation",
  "view_image",
  "memories",
  "code_mode",
  "sleep_tool",
].flatMap((feature) => ["--disable", feature]);

// Keep Bun available outside Codex's transient command shims.
export function teamPath() {
  return [dirname(process.execPath), "/usr/bin", "/bin"].join(":");
}

export function teamClient(
  root: string,
  path = teamPath(),
  bridge = resolve(import.meta.dir, "../../bin/mcp-lsp-bridge"),
) {
  return connect(root, [bridge], {
    PATH: path,
    GUARDIAN_SHARED: "1",
    GUARDIAN_PROFILE: "1",
  });
}

export function permitted(
  name: unknown,
  args: unknown,
): { name: string; args: object } {
  if (name === "get_status" && isDeepStrictEqual(args, scope))
    return { name, args: scope };
  if (
    name === "get_details" &&
    args &&
    typeof args === "object" &&
    "id" in args &&
    typeof args.id === "string" &&
    args.id &&
    Object.keys(args).length === 1
  )
    return { name, args: { id: args.id } };
  throw Error("Outside team verification scope");
}

const tools = [
  {
    name: "get_status",
    description: "Verify the affected leaf with compact results.",
    inputSchema: {
      type: "object",
      required: ["scope", "files", "compact"],
      additionalProperties: false,
      properties: {
        scope: { type: "string", enum: ["affected"] },
        files: {
          type: "array",
          minItems: 1,
          maxItems: 1,
          items: { type: "string", enum: [target] },
        },
        compact: { type: "boolean", enum: [true] },
      },
    },
  },
  {
    name: "get_details",
    description: "Retrieve owner-held historical evidence by ID.",
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: { id: { type: "string", minLength: 1 } },
    },
  },
];

export async function relayTeam(
  client: Pick<Awaited<ReturnType<typeof teamClient>>, "call" | "close">,
  source: NodeJS.ReadableStream = process.stdin,
  write: (line: string) => void = console.log,
) {
  const input = createInterface({ input: source });
  try {
    for await (const line of input) {
      const request = JSON.parse(line);
      if (request.id === undefined) continue;
      const envelope = { jsonrpc: "2.0", id: request.id };
      try {
        let result;
        if (request.method === "initialize")
          result = {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "guardian-team", version: "1.0.0" },
          };
        else if (request.method === "tools/list") result = { tools };
        else if (request.method === "ping") result = {};
        else if (request.method === "tools/call") {
          const { name, args } = permitted(
            request.params.name,
            request.params.arguments,
          );
          const value = await client.call(name, args);
          result = { content: [{ type: "text", text: JSON.stringify(value) }] };
        } else throw Error("Unsupported method");
        write(JSON.stringify({ ...envelope, result }));
      } catch {
        write(
          JSON.stringify({
            ...envelope,
            error: { code: -32602, message: "Rejected team call" },
          }),
        );
      }
    }
  } finally {
    input.close();
    await client.close();
  }
}

if (import.meta.main)
  await relayTeam(await teamClient(process.cwd(), process.argv[2]));
