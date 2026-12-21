import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "./mcp-client";

// The test process announces readiness over a socket, then blocks until released.
// Its connection closing before release demonstrates that cancellation reached the child.
for (const mode of ["disconnect", "notification", "subscriber", "edit"]) {
  test("shared " + mode + " respects gated test ownership", async () => {
    const root = mkdtempSync(join(tmpdir(), "guardian-cancel-"));
    const path = join(root, "gate.sock");
    const ready = Promise.withResolvers<Socket>();
    const connections = new Set<Socket>();
    const server = createServer((socket) => {
      connections.add(socket);
      ready.resolve(socket);
    });
    const clients: Awaited<ReturnType<typeof connect>>[] = [];
    try {
      server.listen(path);
      await once(server, "listening");
      writeFileSync(
        join(root, "slow.test.ts"),
        `
        import { test } from "bun:test";
        import { createConnection } from "node:net";
        import { once } from "node:events";
        test("gated", async () => {
          const socket = createConnection("gate.sock");
          await once(socket, "data");
          socket.end();
        }, 30000);
      `,
      );
      writeFileSync(
        join(root, "fast.test.ts"),
        'import {test} from "bun:test";test("fast", () => {});',
      );
      const env = {
        ...process.env,
        GUARDIAN_SHARED: "1",
        GUARDIAN_TYPES: "off",
        GUARDIAN_LINT: "off",
      };
      const a = await connect(root, undefined, env);
      clients.push(a);
      const b = await connect(root, undefined, env);
      clients.push(b);
      const shared = mode === "subscriber" || mode === "edit";
      const args = { scope: "affected", files: ["slow.test.ts"] };
      const fastArgs = {
        scope: "affected",
        files: ["fast.test.ts"],
        compact: true,
      };
      const oldest =
        mode === "subscriber"
          ? await b.call("get_status", fastArgs)
          : undefined;
      const slow = shared
        ? a.cancellable("get_status", { ...args, compact: true })
        : a.cancellable("force_run", { files: args.files });
      const interrupted = slow.result.catch(() => null);
      const socket = await ready.promise;
      const closed = once(socket, "close");
      if (shared) {
        if (mode === "edit")
          writeFileSync(
            join(root, "slow.test.ts"),
            'import {test} from "bun:test";test("new", () => {throw Error("saved")});',
          );
        const subscriber = b.call("get_status", args);
        // Ordered owner messages: the detail response proves subscription before disconnect.
        await expect(b.call("get_details", { id: "unknown" })).rejects.toThrow(
          "Unknown or expired",
        );
        if (oldest) {
          slow.cancel();
          // Same socket barrier proves the owner processed cancellation before release.
          await a.call("get_details", { id: oldest.id });
        }
        await a.close();
        expect(await interrupted).toBeNull();
        socket.write("release");
        const reply = await subscriber;
        expect(reply.status).toBe(mode === "edit" ? "FAIL" : "PASS");
        expect(reply.executed).toBe(mode === "edit" ? 1 : 0);
        if (oldest) {
          // The cancelled subscriber must not occupy a slot in the 16-entry detail cache.
          for (let i = 0; i < 15; i++) await b.call("get_status", fastArgs);
          const retained = await b.call("get_details", { id: oldest.id });
          expect(retained.revision).toBe(oldest.revision);
        }
        await closed;
        return;
      }
      if (mode === "disconnect") await a.close();
      else slow.cancel();
      expect(await interrupted).toBeNull();
      const fast = await b.call("get_status", {
        scope: "affected",
        files: ["fast.test.ts"],
      });
      expect(fast.status).toBe("PASS");
      expect(fast.pending).toBe(1);
      await closed;
      if (mode === "disconnect") {
        const fresh = await connect(root, undefined, env);
        clients.push(fresh);
        const reused = await fresh.call("get_status", fastArgs);
        expect(reused).toMatchObject({
          status: "PASS",
          ownerId: fast.ownerId,
          revision: fast.revision,
          generation: fast.generation,
          executed: 0,
          reused: 1,
        });
        expect((await b.call("get_details", { id: reused.id })).ownerId).toBe(
          fast.ownerId,
        );
      }
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      for (const socket of connections) socket.destroy();
      server.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
