import { loader } from "fumadocs-core/source";
import { defineDocs } from "fumadocs-mdx/macro";
import { basePath } from "./site.ts";

// Static rendering and hydration both need the body and TOC synchronously.
const docs = defineDocs({ dir: "content", docs: { async: false } });

export const source = loader({
  baseUrl: basePath || "/",
  source: docs.toFumadocsSource(),
});

export type DocPage = ReturnType<typeof source.getPages>[number];
