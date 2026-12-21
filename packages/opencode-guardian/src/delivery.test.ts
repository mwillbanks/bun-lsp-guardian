import { expect, test } from "bun:test";
import type { SessionContext } from "@opencode/plugin/promise/session";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEffectiveInventory } from "../../guardian/src/workspace/graph";
import plugin from "./index";
import { delta, toolBlock, chooseDelivery } from "./delivery";
test("prefer only one lane", () => {
  expect(chooseDelivery(true, true)).toBe("events");
  expect(chooseDelivery(false, true)).toBe("resources");
  expect(chooseDelivery(false, false)).toBe("pull");
});
test("emit only validated, current, relevant receipts", () => {
  const change = {
    revision: "a".repeat(64),
    id: "a".repeat(16),
    status: "PASS",
    scope: "affected",
    selected: 2,
    workspaceStatus: "UNVERIFIED",
    roles: ["reviewer"],
  };
  expect(delta(change, "editor", change.revision)).toBeUndefined();
  expect(delta(change, "reviewer", "b".repeat(64))).toBeUndefined();
  expect(delta(change, "reviewer", change.revision, change.id)).toBeUndefined();
  expect(
    delta(
      { ...change, status: "PASS\nmalformed" },
      "reviewer",
      change.revision,
    ),
  ).toBeUndefined();
  for (const invalid of [
    { historical: true },
    { expired: true },
    { selected: 0 },
    { generation: 2, verifiedGeneration: 1 },
  ])
    expect(
      delta({ ...change, ...invalid }, "reviewer", change.revision),
    ).toBeUndefined();
  expect(
    delta({ ...change, pending: 17 }, "reviewer", change.revision)?.text,
  ).toContain("workspace partial; 17 pending");
  expect(
    delta(
      { ...change, workspaceStatus: "FAIL", pending: 0 },
      "reviewer",
      change.revision,
    )?.text,
  ).toContain("workspace failed; 0 pending");
});
test("count text blocks after projection, never hidden metadata", () => {
  const item = toolBlock("x", {
    type: "content",
    value: [
      { type: "text", text: "ok" },
      { type: "text", text: "Exit code: 1" },
    ],
  });
  expect(item?.bytes).toBe(15);
  const value = { error: "missing file", content: [] };
  expect(toolBlock("x", { type: "error", value })?.bytes).toBe(
    Buffer.byteLength(JSON.stringify(value)),
  );
  expect(toolBlock("x", { type: "image" })).toBeUndefined();
});
test("managed receipts deliver the same context with or without tracing", async () => {
  const directory = mkdtempSync(join(tmpdir(), "guardian-managed-"));
  try {
    const mailbox = join(directory, "mailbox");
    const trace = join(directory, "trace");
    const revision = createEffectiveInventory(directory).scan().fingerprint;
    const receipt = {
      revision,
      status: "PASS",
      scope: "affected",
      selected: 2,
      workspaceStatus: "UNVERIFIED",
      roles: ["reviewer"],
    };
    async function collect(options: { mode: string; trace?: string }) {
      type ContextHook = (event: SessionContext) => Promise<void>;
      const hooks: ContextHook[] = [];
      await plugin.setup({
        options: { ...options, mailbox, role: "reviewer" },
        location: { directory },
        session: {
          hook(name: string, handler: ContextHook) {
            expect(name).toBe("context");
            hooks.push(handler);
          },
        },
      } as unknown as Parameters<typeof plugin.setup>[0]);
      const [contextHook] = hooks;
      if (!contextHook) throw new Error("Missing context hook");

      const deliver = async (
        id: string,
        sessionID: string,
        status = "PASS",
      ) => {
        writeFileSync(
          mailbox,
          JSON.stringify({ ...receipt, id: id.repeat(16), status }),
        );
        const event = {
          sessionID,
          messages: [],
          system: [],
        } as unknown as SessionContext;
        await contextHook(event);
        return event.system.map((part) => {
          if (part.type !== "text") throw new Error("Expected text receipt");
          return part.text;
        });
      };

      return [
        await deliver("a", "ses_first"),
        await deliver("b", "ses_first"),
        await deliver("c", "ses_first", "FAIL"),
        await deliver("c", "ses_first", "FAIL"),
        await deliver("b", "ses_second"),
      ];
    }

    const untraced = await collect({ mode: "managed" });
    expect(await collect({ mode: "managed", trace })).toEqual(untraced);
    expect(
      await collect({ mode: "managed", trace: join(mailbox, "trace") }),
    ).toEqual(untraced);
    const pass = [
      "Current handoff: affected PASS (2 suites). Workspace not certified.",
    ];
    expect(untraced).toEqual([
      pass,
      [],
      [
        "Guardian cccccccc: FAIL affected (2 suites); workspace partial. Check current evidence.",
      ],
      [],
      pass,
    ]);
    expect(
      readFileSync(trace, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).step),
    ).toEqual([1, 2, 3, 4, 1]);
    const project = await collect({ mode: "project" });
    expect(project[1]).toEqual([
      "Guardian bbbbbbbb: PASS affected (2 suites); workspace partial. Current on this revision. Reuse for matching scope without another status call.",
    ]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
