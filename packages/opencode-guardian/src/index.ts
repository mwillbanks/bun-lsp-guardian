import { createHash } from "node:crypto";
const hash = (v: string) => createHash("sha256").update(v).digest("hex");
import { projectCatalog } from "./catalog";
import { Plugin } from "@opencode/plugin";
import { appendFileSync, readFileSync } from "node:fs";
import { delta, toolBlock } from "./delivery";
import { createEffectiveInventory } from "../../guardian/src/workspace/graph";

export default Plugin.define({
  id: "guardian-context",
  async setup(ctx) {
    const { trace, mode = "project", mailbox, role } = ctx.options;
    let inventory: ReturnType<typeof createEffectiveInventory> | undefined;
    const sessions = new Map<string, { step: number; last?: string }>();
    await ctx.session.hook("context", async (event) => {
      const current = sessions.get(event.sessionID) ?? { step: 0 };
      sessions.set(event.sessionID, current);
      const step = ++current.step;
      const items = [];
      let unknown = false;
      for (const [index, message] of event.messages.entries()) {
        if (message.role !== "tool") continue;
        const content = [...message.content];
        for (const [j, part] of content.entries()) {
          if (part.type !== "tool-result") continue;
          let result = part.result;
          if (
            (mode === "project" || mode === "managed") &&
            part.name === "execute"
          ) {
            if (result.type === "text" && typeof result.value === "string")
              result = { ...result, value: projectCatalog(result.value) };
            if (result.type === "content" && result.value.length === 1)
              result = {
                ...result,
                value: result.value.map((block) =>
                  block.type === "text"
                    ? { ...block, text: projectCatalog(block.text) }
                    : block,
                ),
              };
            content[j] = { ...part, result };
          }
          const item = toolBlock(hash(part.id), result);
          if (item)
            items.push({
              ...item,
              shape: part.result.type,
              execute: part.name === "execute",
            });
          else {
            unknown = true;
            items.push({ id: hash(part.id), unsupported: part.result.type });
          }
        }
        if (mode === "project" || mode === "managed")
          event.messages[index] = { ...message, content };
      }
      let injection;
      if (
        (mode === "push" || mode === "project" || mode === "managed") &&
        typeof mailbox === "string" &&
        typeof role === "string"
      ) {
        try {
          const raw = JSON.parse(readFileSync(mailbox, "utf8"));
          if (
            raw.id !== current.last &&
            (mode !== "managed" || step === 1 || raw.status !== "PASS")
          ) {
            inventory ??= createEffectiveInventory(ctx.location.directory);
            const evidence = delta(
              raw,
              role,
              inventory.scan().fingerprint,
              current.last,
            );
            if (evidence) {
              const { countTokens } =
                await import("gpt-tokenizer/encoding/o200k_base");
              const text =
                mode === "managed" &&
                raw.status === "PASS" &&
                raw.scope === "affected"
                  ? "Current handoff: affected PASS (" +
                    raw.selected +
                    " suites). Workspace not certified."
                  : evidence.text;
              event.system.push({ type: "text", text });
              current.last = evidence.id;
              injection = {
                injected: evidence.id,
                injectedTokens: countTokens(text),
                injectedBytes: Buffer.byteLength(text),
              };
            }
          }
        } catch {
          /* No current receipt: normal pull remains available. */
        }
      }
      if (typeof trace === "string") {
        try {
          appendFileSync(
            trace,
            JSON.stringify({
              step,
              session: hash(event.sessionID),
              items,
              unknown,
              ...injection,
            }) + "\n",
            { mode: 0o600 },
          );
        } catch {
          // Trace gaps invalidate benchmark evidence, not the delivered context.
        }
      }
    });
  },
});
