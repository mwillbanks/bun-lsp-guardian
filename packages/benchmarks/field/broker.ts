import { appendFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { modernVersion } from "../../guardian/src/mcp/protocol";
import { eventsExtension } from "../../guardian/src/mcp/events";
import { createEffectiveInventory } from "../../guardian/src/workspace/graph";
import { delta } from "../../opencode-guardian/src/delivery";
import { execute, type Driver } from "./actors";
import { isRecord } from "./usage";
import { evidenceScope, requestScopeHash } from "./cohorts";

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

import {
  openBroker,
  spawnBroker,
  type ObserveStatus,
} from "../../opencode-guardian/src/broker";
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
      const mailbox = join(f.cache, "receipts");
      const inventory = createEffectiveInventory(f.root);
      const { child, closed, reap } = spawnBroker(
        guardian,
        f.root,
        ownerEnvironment(f, guardian),
      );
      const active = Promise.withResolvers<void>();
      let failure: unknown;
      let closing = false;
      const fail = (error: unknown) => {
        failure ??= error;
        active.reject(error);
        reap(true);
      };
      child.once("error", fail);
      child.stdin.on("error", fail);
      const lines = createInterface({ input: child.stdout });
      // A destroyed pipe can close without emitting end.
      child.stdout.once("close", () => lines.close());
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
          fail(error);
          rmSync(mailbox, { force: true });
        }
      })();
      const abort = () => {
        active.reject(signal.reason);
        reap(true);
      };
      signal.addEventListener("abort", abort, { once: true });
      const close = async () => {
        closing = true;
        reap(false);
        try {
          if (!failure && child.stdin.writable && !signal.aborted) {
            child.stdin.end(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "notifications/cancelled",
                params: { requestId: 1 },
              }) + "\n",
            );
          }
        } finally {
          await Promise.all([closed, reading]);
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
    {
      session: ReturnType<typeof acceptanceSession>;
      boundaryTail: Promise<void>;
      observe?: ObserveStatus;
      concurrent: number;
    }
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
        const client = {
          assertConnected: broker.assertConnected,
          async status(
            files: string[],
            coverage: boolean,
            cancel: AbortSignal,
          ) {
            const observe = sessions.get(f)?.observe;
            let completed: Parameters<ObserveStatus>[0] | undefined;
            const start = control ? performance.now() : 0;
            try {
              const result = await broker.status(
                files,
                coverage,
                cancel,
                (call) => {
                  completed = call;
                },
              );
              if (coverage) control?.coverage(result);
              return result;
            } finally {
              control?.toolWait(
                coverage ? "get_coverage" : "get_status",
                performance.now() - start,
              );
              if (completed) observe?.(completed);
            }
          },
        };
        session = acceptanceSession(
          f.root,
          client,
          roles,
          f.digest,
          inventory.scan,
        );
        sessions.set(f, {
          session,
          concurrent: 0,
          boundaryTail: Promise.resolve(),
        });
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
      // Acceptance owns one report callback and baseline per session.
      const previous = entry.boundaryTail;
      const slot = Promise.withResolvers<void>();
      entry.boundaryTail = slot.promise;
      await previous;
      const boundary = await (async () => {
        signal.throwIfAborted();
        const revision = observer.snapshot();
        task.progress?.("boundary");
        const pending = new Map<
          Record<string, unknown>,
          Parameters<ObserveStatus>[0]
        >();
        const report: ObserveStatus = ({
          name,
          arguments: args,
          started,
          finished,
          evidence,
        }) => {
          const scope = evidenceScope(name, args.scope, args.files);
          observer.status(
            role,
            "host-" + role + "-" + scope,
            scope,
            evidence ?? {},
            revision,
            false,
            {
              started,
              finished,
              scopeHash: requestScopeHash(name, args.scope, args.files),
            },
          );
        };
        let accepting = true;
        entry.observe = (call) => {
          if (accepting && call.evidence) pending.set(call.evidence, call);
          else report({ ...call, evidence: undefined });
        };
        try {
          return await entry.session.boundary(
            role,
            scenario === "coverage",
            signal,
            (value) => {
              const call = pending.get(value);
              if (!call) return;
              pending.delete(value);
              report(call);
            },
          );
        } finally {
          accepting = false;
          delete entry.observe;
          for (const call of pending.values())
            report({ ...call, evidence: undefined });
        }
      })().finally(slot.resolve);
      const lifecycle = { role, ...boundary };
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
