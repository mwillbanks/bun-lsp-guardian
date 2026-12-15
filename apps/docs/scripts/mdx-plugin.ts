import { resolve } from "node:path";
import type { BunPlugin } from "bun";
import { createMdxPlugin } from "fumadocs-mdx/bun";

export const mdxPlugin: BunPlugin = {
  name: "guardian-docs-mdx",
  async setup(build) {
    build.onResolve(
      { filter: /\.(?:mdx?|json)\?macro_id=/ },
      ({ resolveDir, path }) => ({
        path: resolve(resolveDir, path.split("?")[0]!),
      }),
    );
    await createMdxPlugin({ macro: { include: ["lib/source.ts"] } }).setup(
      build,
    );
  },
};
