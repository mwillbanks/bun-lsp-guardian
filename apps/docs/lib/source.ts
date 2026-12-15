import { loader } from "fumadocs-core/source";
import { defineDocs } from "fumadocs-mdx/macro";
import { basePath } from "./site.ts";

const docs = defineDocs({ dir: "content" });

export const source = loader({
  baseUrl: basePath || "/",
  source: docs.toFumadocsSource(),
});

export type DocPage = ReturnType<typeof source.getPages>[number];
