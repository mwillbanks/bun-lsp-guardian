#!/usr/bin/env bun
import { openBroker } from "./broker";
import { acceptanceSession } from "./session";
import { snapshot } from "../../guardian/src/workspace/inventory";
import { brief } from "../../guardian/src/mcp/receipts";

export async function accept(command: string[], signal: AbortSignal) {
  if (!command.length) throw Error("Expected -- followed by a command");
  signal.throwIfAborted();
  const root = process.cwd();
  const env = { ...process.env, GUARDIAN_SHARED: "1" };
  const guardian = process.env.GUARDIAN_EXECUTABLE ?? "guardian";
  let session: ReturnType<typeof acceptanceSession> | undefined;
  const broker = await openBroker(guardian, root, env, signal, (event) =>
    session?.event(event),
  );
  try {
    const before = snapshot(root).fingerprint;
    session = acceptanceSession(root, broker, ["signoff"], crypto.randomUUID());
    const child = Bun.spawn(command, {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
      env,
      signal,
    });
    const code = await child.exited;
    if (code !== 0) return code;
    if (before === snapshot(root).fingerprint) {
      console.error("No changed Guardian inputs; no verification claimed.");
      return 0;
    }
    const result = await session.boundary("signoff", false, signal, (value) =>
      console.error(brief(value)),
    );
    if (!result.success) {
      console.error("Guardian did not accept the changed workstream.");
      return 1;
    }
    if (result.reused) console.error("PASS · current affected evidence reused");
    return 0;
  } finally {
    await broker.close();
  }
}
if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "--") args.shift();
  if (!args.length || args[0]!.startsWith("-"))
    throw Error("Usage: guardian-accept -- command [arguments]");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    process.exitCode = await accept(args, controller.signal);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
