import { homedir } from "node:os";
import { analytics } from "./analytics";
import { configure, doctor, type Context } from "./config";
import { record } from "../mcp/protocol";
type Serve = typeof import("../../mcp-lsp-bridge").serveMcp;
async function status(files: string[], serve: Serve) {
  let value: unknown;
  async function* input() {
    const frame = (id: number, method: string, params: object) =>
      Buffer.from(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
    yield frame(1, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "guardian-cli", version: "1" },
    });
    yield frame(2, "tools/call", {
      name: "get_status",
      arguments: {
        compact: true,
        ...(files.length ? { scope: "affected", files } : {}),
      },
    });
  }
  await serve(
    input(),
    async (message) => {
      if ("id" in message && message.id === 2) {
        if ("result" in message && record(message.result))
          value = message.result.structuredContent;
      }
      return Buffer.byteLength(JSON.stringify(message)) + 1;
    },
    undefined,
    true,
  );
  if (!record(value)) throw Error("Guardian could not verify this project");
  return value;
}
export async function command(
  argv: string[],
  serve: Serve,
  c: Context = {
    home: homedir(),
    root: process.cwd(),
    env: process.env,
    which: Bun.which,
  },
) {
  const [name, ...args] = argv;
  if (name === "setup" || name === "remove")
    return configure(c, args, name === "remove");
  if (name === "doctor" && !args.length) return doctor(c);
  if (name === "status" && !args.some((x) => x.startsWith("-")))
    return status(args, serve);
  if (name === "analytics") return analytics(c.home, args);
  if (name === "--help" || name === "help")
    return {
      commands: [
        "setup|remove [--client codex|claude|opencode|all] [--dry-run] [--project]",
        "doctor",
        "status [changed paths...]",
        "skills list",
        "analytics [sessions|tools|performance|duplicates|export] [--format json]",
      ],
    };
  throw Error("Unknown arguments. Run guardian --help.");
}
