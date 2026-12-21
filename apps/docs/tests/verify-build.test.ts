import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyBuild } from "../scripts/verify-build.ts";
import { pages, pagePath, site } from "../src/pages.ts";

const base = "/guide/";
const links = `<a href="/guide/setup#hello%20world">Setup</a><img src="/guide/assets/logo.svg">`;
const command = "<code>bun install -g @mwillbanks/bun-lsp-guardian</code>";

function output() {
  const files = new Map<string, string>();
  for (const { slug, title, file } of pages) {
    const canonical = new URL(slug ? slug + "/" : "", site.url);
    files.set(
      slug ? slug + "/index.html" : "index.html",
      `<!doctype html>
      <title>${title}</title>
      <link rel="canonical" href="${canonical}">
      <meta property="og:image"><meta name="description">
      <h1 id="hello world">${title}</h1>
      ${command}${links}`,
    );
    files.set(
      file,
      "# " + title + '\n```json\n{"ok":true}\n```\n```toml\nok = true\n```',
    );
  }
  files.set(
    "manifest.webmanifest",
    JSON.stringify({ start_url: base, scope: base, name: site.name }),
  );
  files.set(
    "search.json",
    JSON.stringify({
      type: "advanced",
      internalDocumentIDStore: {
        internalIdToId: pages.map(({ slug }) =>
          pagePath(base, slug).slice(0, -1),
        ),
      },
    }),
  );
  for (const name of [
    "social-preview.png",
    "jakarta.woff2",
    "hero.svg",
    "logo.svg",
    "favicon.svg",
  ])
    files.set("assets/" + name, "asset");
  files.set("llms.txt", pages.map(({ file }) => file).join("\n"));
  files.set("llms-full.txt", "All pages");
  files.set(".nojekyll", "");
  return files;
}

test("verifies a full nested docs site and identifies defective build artifacts", async () => {
  const outDir = await mkdtemp(join(tmpdir(), "guardian-docs-"));
  const files = output();
  const verify = () => verifyBuild({ outDir, base });
  try {
    for (const [name, content] of files)
      await Bun.write(join(outDir, name), content);
    await verify();
    const index = files.get("index.html")!;
    const setup = files.get("setup/index.html")!;
    for (const [name, value, error] of [
      ["index.html", index.replace("<title>", ""), "Missing <title>"],
      [
        "index.html",
        index.replace("<!doctype html>", ""),
        "Missing HTML document",
      ],
      [
        "setup/index.html",
        setup.replace(command, ""),
        "Missing global installation command: /guide/setup/",
      ],
      ["setup.md", "  ", "Empty Markdown: /guide/setup/"],
      [
        "index.html",
        index.replace(links, '<a href="/outside/">'),
        "Link escapes docs base",
      ],
      [
        "index.html",
        index.replace(links, '<a href="/guide/#absent">'),
        "Missing anchor",
      ],
      [
        "index.html",
        index.replace(links, '<script src="/guide/missing.js"></script>'),
        "Missing output",
      ],
      ["manifest.webmanifest", "{}", "Invalid manifest"],
      ["assets/logo.svg", "", "Missing asset: logo.svg"],
      [
        "search.json",
        '{"type":"advanced"}',
        "Search index does not cover every page",
      ],
      ["llms.txt", "index.md", "Missing agent export: llms.txt"],
      ["llms-full.txt", "  ", "Empty agent export: llms-full.txt"],
    ] as const) {
      await Bun.write(join(outDir, name), value);
      await expect(verify()).rejects.toThrow(error);
      await Bun.write(join(outDir, name), files.get(name)!);
    }
    await rm(join(outDir, ".nojekyll"));
    await expect(verify()).rejects.toThrow("Missing Pages marker");
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
});
