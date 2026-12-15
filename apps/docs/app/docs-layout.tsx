import { DocsLayout } from "fumadocs-ui/layouts/docs";
import type { ReactNode } from "react";
import { source } from "../lib/source.ts";
import { site, sitePath } from "../lib/site.ts";

export function DocumentationLayout({ children }: { children: ReactNode }) {
  return (
    <DocsLayout
      nav={{
        title: (
          <span className="brand">
            <img
              src={sitePath("/assets/logo.svg")}
              width="36"
              height="27"
              alt=""
            />
            {site.name}
          </span>
        ),
        url: sitePath("/"),
      }}
      githubUrl={site.repository}
      tree={source.getPageTree()}
    >
      {children}
    </DocsLayout>
  );
}
