import { source } from "../lib/source.ts";
import { basePath, site, sitePath } from "../lib/site.ts";
import { pages } from "../src/pages.ts";
import { Article } from "./article.tsx";
import { DocumentationLayout } from "./docs-layout.tsx";
import { Home } from "./home.tsx";
import { Layout } from "./layout.tsx";

export function documentPath(pathname: string): string {
  const path = pathname.startsWith(basePath)
    ? pathname.slice(basePath.length)
    : pathname;
  return path.endsWith("/") ? path : path + "/";
}

const pagesByPath = new Map(
  source.getPages().map((page) => [documentPath(page.url), page]),
);

export function Site({ path }: { path: string }) {
  const page = pagesByPath.get(path);
  const metadata = pages.find(
    (item) => item.slug === path.slice(1).replace(/\/$/, ""),
  );
  const title =
    metadata?.title ??
    (page
      ? page.data.title + " · " + site.name
      : "Page not found · " + site.name);
  const description =
    path === "/"
      ? site.description
      : (page?.data.description ?? site.description);
  const canonical = new URL(path.slice(1), site.url).href;
  return (
    <Layout
      pathname={page?.url ?? sitePath(path)}
      title={title}
      description={description}
      canonical={canonical}
    >
      {path === "/" ? (
        <Home />
      ) : page ? (
        <DocumentationLayout>
          <Article page={page} />
        </DocumentationLayout>
      ) : (
        <main>
          <h1>Page not found</h1>
          <a href={sitePath("/")}>Home</a>
        </main>
      )}
    </Layout>
  );
}
