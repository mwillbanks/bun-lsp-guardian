import { frame, Frames } from "../../packages/guardian/src/lsp/client";

// Controlled stdio peer for transport integration, never a test runner.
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
