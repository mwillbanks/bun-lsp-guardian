import { appendFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { modernVersion } from "../../guardian/src/mcp/protocol";
import { eventsExtension } from "../../guardian/src/mcp/events";
import { createEffectiveInventory } from "../../guardian/src/workspace/graph";
import { delta } from "../../opencode-guardian/src/delivery";
import { execute, type Driver } from "./actors";
import { isRecord } from "./usage";

const name = "guardian.evidence.changed";
const roles = ["editor", "reviewer", "verifier", "signoff"];

export function publishReceipt(
  mailbox: string,
  params: unknown,
  revision: string,
) {
  if (!isRecord(params) || params.name !== name || !isRecord(params.data))
    return;
  const { status, scope, selected, workspaceStatus, pending } = params.data;
  const receipt = {
    id: params.eventId,
    roles,
    status,
    scope,
    selected,
    paths: params.data.paths,
    workspaceStatus,
    revision: params.data.revision,
  };
  if (pending !== false || !delta(receipt, "editor", revision)) {
    rmSync(mailbox, { force: true });
    return;
  }
  const tmp = mailbox + ".tmp";
  writeFileSync(tmp, JSON.stringify(receipt), { mode: 0o600 });
  renameSync(tmp, mailbox);
}

import { openBroker } from "../../opencode-guardian/src/broker";
import { acceptanceSession } from "../../opencode-guardian/src/session";
import type { Fixture } from "./contract";
export function withBroker(
  driver: Driver,
  guardian: string,
  setupGuardian = guardian,
): Driver {
  return {
    ...driver,
    async setup(f, arm, signal) {
      if (arm !== "guardian") return driver.setup?.(f, arm, signal);
      if (
        (await execute([setupGuardian, "skills", "setup"], f, signal)).code !==
        0
      )
        throw Error("Guardian setup failed");
      signal.throwIfAborted();
      const env = ownerEnvironment(f, guardian);
      const child = Bun.spawn([guardian], {
        cwd: f.root,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      });
      const mailbox = join(f.cache, "receipts");
      const inventory = createEffectiveInventory(f.root);
      const active = Promise.withResolvers<void>();
      let failure: unknown;
      let closing = false;
      const lines = createInterface({ input: Readable.from(child.stdout) });
      const reading = (async () => {
        try {
          for await (const line of lines) {
            const { method, params, id } = JSON.parse(line);
            if (id === 1 && !closing) throw Error("Guardian stream rejected");
            if (params?._meta?.["io.modelcontextprotocol/subscriptionId"] !== 1)
              continue;
            if (method === "notifications/events/active") {
              if (params.truncated) rmSync(mailbox, { force: true });
              active.resolve();
            }
            if (method === "notifications/events/event")
              publishReceipt(mailbox, params, inventory.scan().fingerprint);
          }
          if (!closing) throw Error("Guardian stream closed");
        } catch (error) {
          failure = error;
          active.reject(error);
          rmSync(mailbox, { force: true });
        }
      })();
      const abort = () => {
        active.reject(signal.reason);
        child.kill();
      };
      signal.addEventListener("abort", abort, { once: true });
      const close = async () => {
        closing = true;
        try {
          if (child.exitCode === null && !signal.aborted) {
            child.stdin.write(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/cancelled",
                params: { requestId: 1 },
              }) + "\n",
            );
            await child.stdin.end();
          }
        } finally {
          await Promise.all([child.exited, reading]);
          signal.removeEventListener("abort", abort);
        }
        if (failure) throw failure;
      };
      try {
        const _meta = {
          "io.modelcontextprotocol/protocolVersion": modernVersion,
          "io.modelcontextprotocol/clientCapabilities": {
            extensions: { [eventsExtension]: {} },
          },
        };
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "events/stream",
            params: { name, arguments: { autoVerify: false }, _meta },
          }) + "\n",
        );
        await child.stdin.flush();
        await active.promise;
        return close;
      } catch (error) {
        await close();
        throw error;
      }
    },
  };
}

function ownerEnvironment(f: Fixture, guardian: string) {
  const env = {
    HOME: f.home,
    TMPDIR: process.env.TMPDIR,
    PATH: [
      f.cache,
      join(f.root, "node_modules/.bin"),
      process.env.PATH,
      dirname(guardian),
    ].join(":"),
    GUARDIAN_SHARED: "1",
  };
  return env;
}

export function withFinalization(
  driver: Driver,
  guardian: string,
  control?: {
    splitEdits: boolean;
    coverage: (value: Record<string, unknown>) => void;
    toolWait: (tool: string, ms: number) => void;
  },
): Driver {
  const sessions = new WeakMap<
    Fixture,
    { session: ReturnType<typeof acceptanceSession>; concurrent: number }
  >();
  return {
    async setup(f, arm, signal) {
      if (arm !== "guardian") return driver.setup?.(f, arm, signal);
      if ((await execute([guardian, "skills", "setup"], f, signal)).code !== 0)
        throw Error("Guardian setup failed");
      appendFileSync(
        join(f.root, "AGENTS.md"),
        "\nHost-managed verification is active. Guardian checks changed files at handoff and finalization. Use tools only for feedback needed to proceed.\n",
      );
      const mailbox = join(f.cache, "receipts");
      const inventory = createEffectiveInventory(f.root);
      let session: ReturnType<typeof acceptanceSession> | undefined;
      const broker = await openBroker(
        guardian,
        f.root,
        ownerEnvironment(f, guardian),
        signal,
        (params) => {
          session?.event(params);
          if (params)
            publishReceipt(mailbox, params, inventory.scan().fingerprint);
          else rmSync(mailbox, { force: true });
        },
      );
      try {
        const client = control
          ? {
              assertConnected: broker.assertConnected,
              async status(...args: Parameters<typeof broker.status>) {
                const start = performance.now();
                try {
                  const result = await broker.status(...args);
                  if (args[1]) control.coverage(result);
                  return result;
                } finally {
                  control.toolWait(
                    args[1] ? "get_coverage" : "get_status",
                    performance.now() - start,
                  );
                }
              },
            }
          : broker;
        session = acceptanceSession(
          f.root,
          client,
          roles,
          f.digest,
          inventory.scan,
        );
        sessions.set(f, { session, concurrent: 0 });
      } catch (error) {
        await broker.close();
        throw error;
      }
      return async () => {
        sessions.delete(f);
        await broker.close();
      };
    },
    async turn(task) {
      const result = await driver.turn(task);
      const { fixture, role, signal, observer, scenario } = task;
      if (task.arm !== "guardian" || result.status !== "complete")
        return result;
      const entry = sessions.get(fixture);
      if (!entry) throw Error("Missing Guardian session");
      if (
        !control?.splitEdits &&
        scenario === "concurrent" &&
        (role === "editor" || role === "reviewer") &&
        ++entry.concurrent === 1
      )
        return result;
      const revision = observer.snapshot();
      task.progress?.("boundary");
      const lifecycle = {
        role,
        ...(await entry.session.boundary(
          role,
          scenario === "coverage",
          signal,
          (value) => {
            const scope = value.scope === "targeted" ? "targeted" : "affected";
            observer.status(
              role,
              "host-" + role + "-" + scope,
              scope,
              value,
              revision,
            );
          },
        )),
      };
      if (!lifecycle.success && role !== "signoff")
        return {
          ...result,
          lifecycle,
          message:
            result.message +
            "\nGuardian has not accepted this handoff. Check current diagnostics before signoff.",
        };
      if (role === "signoff" && !lifecycle.success)
        return {
          ...result,
          lifecycle,
          status: "incomplete",
          reason: "driver",
          message: "Guardian did not verify the current changes.",
        };
      return { ...result, lifecycle };
    },
  };
}
