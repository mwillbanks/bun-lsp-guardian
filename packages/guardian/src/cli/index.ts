import { installer, conflictPrompt } from "./installer";
import { listClients } from "./catalog";
import { dockerProfile } from "./docker";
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
    decide: conflictPrompt(),
  },
) {
  const [name, ...raw] = argv;
  const args = raw.filter((x) => x !== "--json");
  if (name === "setup") {
    if (
      raw.includes("--json") ||
      c.env.AI === "1" ||
      !process.stdin.isTTY ||
      !process.stdout.isTTY
    )
      c = { ...c, decide: undefined };
    else if (args.every((x) => x === "--project" || x === "--dry-run"))
      return installer(c, args);
  }
  if (
    (name === "clients" && !args.length) ||
    ((name === "setup" || name === "remove") &&
      !args.includes("--client") &&
      args.every((x) => x === "--project"))
  ) {
    const clients = listClients(c);
    const project = args.includes("--project");
    const detected = clients
      .filter((x) => x.detected && (project ? x.project : x.global))
      .map((x) => x.id);
    const action =
      "guardian " +
      (name === "remove" ? "remove" : "setup") +
      (project ? " --project" : "") +
      " --client ";
    return {
      detected,
      install: action + "all",
      select: action + (detected.slice(0, 2).join(",") || "ID"),
      docker:
        "guardian docker " +
        (name === "remove" ? "remove" : "setup") +
        " --profile ID",
      clients:
        name === "clients"
          ? clients
          : clients.filter((x) => x.detected || "stage" in x),
    };
  }
  if (name === "docker") return dockerProfile(c, args);
  if (name === "setup" || name === "remove")
    return configure(c, args, name === "remove");
  if (name === "doctor" && !args.length) return doctor(c);
  if (name === "status" && !args.some((x) => x.startsWith("-")))
    return status(args, serve);
  if (name === "analytics") return analytics(c.home, args);
  if (name === "--help" || name === "help")
    return {
      commands: [
        "clients",
        "docker setup|remove --profile ID [--image IMAGE] [--dry-run]",
        "setup [--json] [--client ID,ID|all] [--existing skip|migrate|replace] [--dry-run] [--project]",
        "remove [--client ID,ID|all] [--dry-run] [--project]",
        "doctor",
        "status [changed paths...]",
        "skills list",
        "analytics [sessions|tools|performance|duplicates|export] [--format json]",
      ],
    };
  throw Error("Unknown arguments. Run guardian --help.");
}
