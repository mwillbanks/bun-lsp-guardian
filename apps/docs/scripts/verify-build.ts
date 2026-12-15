import { resolve } from "node:path";
import { pages, normalizeBase, pagePath, site } from "../src/pages.ts";
import type { BuildOptions } from "./build.ts";

export async function verifyInstall(source: string, route: string) {
  let found = false;
  let command = "";
  await new HTMLRewriter()
    .on("code", {
      element(element) {
        command = "";
        element.onEndTag(() => {
          if (command.trim() === "bun install -g @mwillbanks/bun-lsp-guardian")
            found = true;
        });
      },
      text(chunk) {
        command += chunk.text;
      },
    })
    .transform(new Response(source))
    .text();
  if (!found) throw new Error("Missing global installation command: " + route);
}

export async function verifyBuild(options: BuildOptions = {}): Promise<void> {
  const base = normalizeBase(options.base ?? Bun.env.GUARDIAN_DOCS_BASE ?? "/");
  const out = resolve(
    options.outDir ?? resolve(import.meta.dirname, "../dist"),
  );
  const ids = new Map<string, Set<string>>();
  const links: Array<{ from: string; href: string }> = [];
  for (const page of pages) {
    const route = pagePath(base, page.slug);
    const source = await Bun.file(resolve(out, page.slug, "index.html")).text();
    if (page.slug === "" || page.slug === "setup")
      await verifyInstall(source, route);
    const anchors = new Set<string>();
    const canonical = new URL(pagePath("/", page.slug).slice(1), site.url).href;
    for (const marker of [
      "<title>" + page.title + "</title>",
      'rel="canonical" href="' + canonical + '"',
      'property="og:image"',
      'name="description"',
      "<h1",
    ]) {
      if (!source.includes(marker))
        throw new Error("Missing " + marker + " in " + route);
    }
    const raw = await Bun.file(resolve(out, page.file)).text();
    for (const match of raw.matchAll(/^```(json|toml)\n([\s\S]*?)^```/gm)) {
      if (match[1] === "json") JSON.parse(match[2]!);
      else Bun.TOML.parse(match[2]!);
    }
    if (!source.startsWith("<!doctype html>"))
      throw new Error(`Missing HTML document: ${route}`);
    await new HTMLRewriter()
      .on("[id]", {
        element(element) {
          const id = element.getAttribute("id");
          if (id) anchors.add(id);
        },
      })
      .on("a[href],link[href],script[src],img[src]", {
        element(element) {
          const href =
            element.getAttribute("href") ?? element.getAttribute("src");
          if (href) links.push({ from: route, href });
        },
      })
      .transform(new Response(source))
      .text();
    ids.set(route, anchors);
    if (
      !(
        await Bun.file(resolve(out, `${page.slug || "index"}.md`)).text()
      ).trim()
    )
      throw new Error(`Empty Markdown: ${route}`);
  }
  for (const { from, href } of links) {
    if (/^(https?:|mailto:)/i.test(href)) continue;
    const target = new URL(href, `https://docs.invalid${from}`);
    if (
      !target.pathname.startsWith(base) &&
      target.pathname !== base.slice(0, -1)
    )
      throw new Error(`Link escapes docs base: ${href}`);
    const anchorSet =
      ids.get(target.pathname) ??
      ids.get(
        target.pathname.endsWith("/") ? target.pathname : target.pathname + "/",
      );
    if (anchorSet) {
      if (
        target.hash &&
        !anchorSet.has(decodeURIComponent(target.hash.slice(1)))
      )
        throw new Error(`Missing anchor: ${href}`);
    } else if (
      !(await Bun.file(
        resolve(out, target.pathname.slice(base.length)),
      ).exists())
    ) {
      throw new Error(`Missing output: ${href}`);
    }
  }
  const manifest = await Bun.file(resolve(out, "manifest.webmanifest")).json();
  if (
    manifest.start_url !== base ||
    manifest.scope !== base ||
    manifest.name !== site.name
  )
    throw new Error("Invalid manifest");
  for (const name of [
    "social-preview.png",
    "jakarta.woff2",
    "hero.svg",
    "logo.svg",
    "favicon.svg",
  ]) {
    if (!Bun.file(resolve(out, "assets", name)).size)
      throw new Error("Missing asset: " + name);
  }
  const search = (await Bun.file(resolve(out, "search.json")).json()) as {
    type?: string;
    internalDocumentIDStore?: { internalIdToId?: string[] };
  };
  const indexed = search.internalDocumentIDStore?.internalIdToId ?? [];
  if (
    search.type !== "advanced" ||
    pages.some(
      (page) =>
        !indexed.includes(pagePath(base, page.slug).replace(/\/$/, "") || "/"),
    )
  )
    throw new Error("Search index does not cover every page");
  for (const name of ["llms.txt", "llms-full.txt"]) {
    const content = await Bun.file(resolve(out, name)).text();
    if (!content.trim()) throw new Error(`Empty agent export: ${name}`);
    if (name === "llms.txt")
      for (const page of pages)
        if (!content.includes(page.file))
          throw new Error(`Missing agent export: ${name}`);
  }
  if (!(await Bun.file(resolve(out, ".nojekyll")).exists()))
    throw new Error("Missing Pages marker");
}

if (import.meta.main) await verifyBuild();
