import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { modernVersion } from "../../packages/guardian/src/mcp/protocol";
import { connect } from "../integration/mcp-client";
import { api, put, tests } from "../e2e/consumer";
import { frame, Frames } from "../../packages/guardian/src/lsp/client";

// Controlled stdio peer for transport integration, never a test runner.
if (import.meta.main) {
  const input = new Frames();
  const requests: number[] = [];
  for await (const chunk of Bun.stdin.stream()) {
    for (const message of input.push(chunk)) {
      if (message.method === "terminate") process.exit(3);
      if (message.method === "echo") {
        requests.push(message.id);
        if (requests.length === 2)
          process.stdout.write(
            frame({
              jsonrpc: "2.0",
              id: "peer",
              method: "unsupported/serverRequest",
            }),
          );
      } else if (message.id === "peer" && message.error?.code === -32601) {
        for (const id of requests.reverse())
          process.stdout.write(frame({ jsonrpc: "2.0", id, result: id }));
      }
    }
  }
}

// A blocked runner cannot finish on its own. Only cancellation should close
// its connection before the test deadline. Keep the MCP client connected.
async function cancelRunner(
  root: string,
  client: Awaited<ReturnType<typeof connect>>,
) {
  const original = await Bun.file(join(root, tests[1])).text();
  const server = createServer();
  const signal = AbortSignal.timeout(10000);
  let socket: Socket | undefined;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal });
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    put(
      root,
      tests[1],
      `import { test } from "bun:test";
import {createConnection} from "node:net";
import {once} from "node:events";
test("pending", async()=>{
 const socket=createConnection(${addr.port},"127.0.0.1");
 await once(socket,"data");
},30000);
`,
    );
    const connected = once(server, "connection", { signal });
    const run = client.cancellable("force_run", { files: [tests[1]] });
    const [runner] = await Promise.race([
      connected,
      run.result.then(() => {
        throw Error("Runner finished before the gate");
      }),
    ]);
    socket = runner as Socket;
    const closed = once(socket, "close", { signal });
    run.cancel();
    await assert.rejects(run.result, /Cancelled by client/);
    await closed;
  } finally {
    socket?.destroy();
    server.close();
    put(root, tests[1], original);
  }
}

// Exercise the packaged bridge with sanitized peers, not simulated live-host claims.
export async function replay(root: string, command: string[], home: string) {
  const open = () =>
    connect(root, command, {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      GUARDIAN_SHARED: "1",
      GUARDIAN_EVIDENCE: "1",
      GUARDIAN_TELEMETRY: "0",
    });
  const anchor = await open();
  try {
    const modern = {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": modernVersion,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    };
    const discover = (await anchor.request("server/discover", modern)) as {
      supportedVersions: string[];
    };
    assert.ok(discover.supportedVersions.includes(modernVersion));
    for (const params of [{}, modern]) {
      const page = (await anchor.request("resources/list", params)) as {
        resources: unknown[];
      };
      assert.ok(page.resources.length);
      const templates = (await anchor.request(
        "resources/templates/list",
        params,
      )) as { resourceTemplates: unknown[] };
      assert.deepEqual(templates.resourceTemplates, []);
    }
    const args = { scope: "affected", files: [api], compact: true };
    const first = await anchor.call("get_status", args);
    assert.equal(first.status, "PASS");
    assert.equal(first.workspaceStatus, "UNVERIFIED");
    assert.equal(first.pending, tests.length - 1);
    const other = await open();
    try {
      const detail = await other.call("get_details", { id: first.id });
      assert.deepEqual(detail.executedFiles, [tests[0]]);
      assert.equal(detail.revision, first.revision);
      await cancelRunner(root, other);
      const repeat = await other.call("get_status", args);
      assert.equal(repeat.ownerId, first.ownerId);
      assert.equal(repeat.status, "PASS");
    } finally {
      await other.close();
    }
    const next = await open();
    try {
      const [a, b] = await Promise.all([
        anchor.call("get_status"),
        next.call("get_status"),
      ]);
      for (const result of [a, b]) {
        assert.equal(result.ownerId, first.ownerId);
        assert.equal(result.status, "PASS");
        assert.equal(result.workspaceStatus, "PASS");
        assert.equal(result.pending, 0);
        assert.equal(result.verifiedGeneration, result.generation);
        assert.deepEqual(result.selectedFiles, [...tests].sort());
        for (const gate of ["tests", "types", "lint"])
          assert.equal(result.providers[gate].state, "PASS");
      }
    } finally {
      await next.close();
    }
  } finally {
    await anchor.close();
  }
}
