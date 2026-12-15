import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createFromSource } from "fumadocs-core/search/server";
import { renderToString } from "react-dom/server";
import { documentPath, Site } from "../app/site.tsx";
import { source } from "../lib/source.ts";
import { base, site, sitePath } from "../lib/site.ts";

const output = process.argv[2];
if (!output) throw new Error("Provide an output directory.");

async function emit(path: string, value: string): Promise<void> {
  const file = join(output!, path);
  await mkdir(dirname(file), { recursive: true });
  await Bun.write(file, value);
}

const pages = source.getPages();
const paths = new Set(["/", ...pages.map((page) => documentPath(page.url))]);
for (const path of paths)
  await emit(
    path.slice(1) + "index.html",
    "<!doctype html>" + renderToString(<Site path={path} />),
  );

const search = await createFromSource(source).staticGET();
await emit("search.json", await search.text());

const llms = [
  "# " + site.name,
  "",
  "> " + site.description,
  "",
  "## Documentation",
  "",
];
const full = ["# " + site.name + " documentation", ""];
for (const page of pages) {
  const path = documentPath(page.url);
  const raw = await Bun.file(join("content", page.path)).text();
  const markdownPath = path === "/" ? "index.md" : path.slice(1, -1) + ".md";
  await emit(markdownPath, raw);
  llms.push(
    "- [" + page.data.title + "](" + new URL(markdownPath, site.url).href + ")",
  );
  full.push(raw, "");
}
await emit("llms.txt", llms.join("\n") + "\n");
await emit("llms-full.txt", full.join("\n---\n"));
await emit(
  "sitemap.xml",
  '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    [...paths]
      .map(
        (path) =>
          "  <url><loc>" +
          new URL(path.slice(1), site.url).href +
          "</loc></url>",
      )
      .join("\n") +
    "\n</urlset>\n",
);
await emit(
  "manifest.webmanifest",
  JSON.stringify({
    name: site.name,
    short_name: "Guardian",
    start_url: base,
    scope: base,
    display: "standalone",
    background_color: "#f9fbfe",
    theme_color: "#060e1b",
    icons: [
      {
        src: sitePath("/assets/logo.svg"),
        sizes: "any",
        type: "image/svg+xml",
      },
    ],
  }),
);
await emit(".nojekyll", "");
