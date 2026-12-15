import { expect, test } from "bun:test";
import { verifyInstall } from "../scripts/verify-build.ts";

test("accept the exact global command across syntax highlighting spans", async () => {
  await verifyInstall(
    '<pre><code><span title="a > b">bun install</span><span> -g @mwillbanks/bun-lsp-guardian</span></code></pre>',
    "/setup/",
  );
});

test("ignore commands outside code blocks and unrelated shell commands", async () => {
  const command = "bun install -g @mwillbanks/bun-lsp-guardian";
  for (const html of [
    `<script>${command}</script>`,
    `<!-- <code>${command}</code> -->`,
    `<code>echo ${command}</code>`,
    "<code>bun install</code><code> -g @mwillbanks/bun-lsp-guardian</code>",
  ])
    await expect(verifyInstall(html, "/")).rejects.toThrow(
      "Missing global installation",
    );
});
