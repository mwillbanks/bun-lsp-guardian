import { Resvg } from "@resvg/resvg-js";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { normalizeBase } from "../src/pages.ts";
import { mdxPlugin } from "./mdx-plugin.ts";

const project = resolve(import.meta.dirname, "..");

export interface BuildOptions {
  base?: string;
  outDir?: string;
}

export async function buildDocs(options: BuildOptions = {}): Promise<void> {
  const base = normalizeBase(options.base ?? Bun.env.GUARDIAN_DOCS_BASE ?? "/");
  const out = resolve(options.outDir ?? resolve(project, "dist"));
  const scratchRoot = resolve(project, "build");
  await mkdir(scratchRoot, { recursive: true });
  const scratch = await mkdtemp(join(scratchRoot, "compile-"));
  const stage = join(scratch, "site");
  await mkdir(join(stage, "assets"), { recursive: true });
  const defines = {
    "process.env.NODE_ENV": JSON.stringify("production"),
    "process.env.GUARDIAN_DOCS_BASE": JSON.stringify(base),
  };
  try {
    const css = Bun.spawn(
      [
        process.execPath,
        "run",
        "tailwindcss",
        "-i",
        "app/styles.css",
        "-o",
        join(stage, "assets/style.css"),
        "--minify",
      ],
      { cwd: project, stdout: "ignore", stderr: "pipe" },
    );
    const cssDiagnostics = new Response(css.stderr).text();
    const [client, server, cssExit, cssError] = await Promise.all([
      Bun.build({
        entrypoints: [resolve(project, "app/client.tsx")],
        target: "browser",
        throw: false,
        outdir: join(stage, "assets"),
        splitting: true,
        minify: true,
        naming: "client.js",
        publicPath: base + "assets/",
        define: defines,
        plugins: [mdxPlugin],
      }),
      Bun.build({
        entrypoints: [resolve(project, "scripts/render.tsx")],
        target: "bun",
        throw: false,
        packages: "external",
        outdir: scratch,
        naming: "render.js",
        define: defines,
        plugins: [mdxPlugin],
      }),
      css.exited,
      cssDiagnostics,
    ]);
    if (!client.success || !server.success || cssExit !== 0) {
      throw new AggregateError(
        [...client.logs, ...server.logs, new Error(cssError)],
        "Documentation compilation failed",
      );
    }
    const heroBase64 = Buffer.from(
      await Bun.file(resolve(project, "src/hero.svg")).arrayBuffer(),
    ).toString("base64");
    await Promise.all([
      ...["logo.svg", "hero.svg", "favicon.svg"].map((asset) =>
        Bun.write(
          join(stage, "assets", asset),
          Bun.file(resolve(project, "src", asset)),
        ),
      ),
      Bun.write(
        join(stage, "assets", "social-preview.png"),
        new Resvg(
          `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="640"><rect width="1280" height="640" fill="#060e1b"/><g font-family="Arial, sans-serif" fill="white" font-weight="bold"><text x="60" y="150" font-size="38">Bun LSP Guardian</text><text x="60" y="300" font-size="60">Verify once.</text><text x="60" y="380" fill="#47f9cc" font-size="54">Share the evidence.</text></g><image x="580" y="80" width="680" height="480" href="data:image/svg+xml;base64,${heroBase64}"/></svg>`,
        )
          .render()
          .asPng(),
      ),
      Bun.write(
        join(stage, "assets", "jakarta.woff2"),
        Bun.file(
          require.resolve("@fontsource-variable/plus-jakarta-sans/files/plus-jakarta-sans-latin-wght-normal.woff2"),
        ),
      ),
    ]);
    const render = Bun.spawn(
      [process.execPath, join(scratch, "render.js"), stage],
      {
        cwd: project,
        env: { ...process.env, GUARDIAN_DOCS_BASE: base },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [renderOut, renderError, renderExit] = await Promise.all([
      new Response(render.stdout).text(),
      new Response(render.stderr).text(),
      render.exited,
    ]);
    if (renderExit !== 0)
      throw new Error(
        "Documentation prerender failed: " + renderError + renderOut,
      );
    await rm(out, { recursive: true, force: true });
    await cp(stage, out, { recursive: true });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

if (import.meta.main) await buildDocs();
