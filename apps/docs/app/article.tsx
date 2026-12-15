import { DocsBody, DocsPage } from "fumadocs-ui/layouts/docs/page";
import defaultMdxComponents from "fumadocs-ui/mdx";
import data from "../src/benchmark.json";
import { pages } from "../src/pages.ts";
import { base } from "../lib/site.ts";
import type { DocPage } from "../lib/source.ts";

function docHref(href: string | undefined): string | undefined {
  if (!href) return href;
  const match = /(?:^|\/)([^/#]+)\.md(#.*)?$/.exec(href);
  if (!match) return href;
  const target = pages.find(
    (page) => page.file.split("/").at(-1) === match[1] + ".md",
  );
  return target
    ? base + (target.slug ? target.slug + "/" : "") + (match[2] ?? "")
    : href;
}

export function Article({ page }: { page: DocPage }) {
  const Content = page.data.body;
  const Anchor = defaultMdxComponents.a;
  return (
    <DocsPage toc={page.data.toc}>
      <DocsBody>
        <Content
          components={{
            ...defaultMdxComponents,
            a: ({ href, ...props }) => (
              <Anchor {...props} href={docHref(href)} />
            ),
          }}
        />
        {page.path === "benchmarks.md" && (
          <>
            <h2>Measured results</h2>
            <p>
              {data.date} · {data.cpu} · {data.os} {data.release} · Bun{" "}
              {data.bun} · TypeScript {data.tools.typescript} · Oxlint{" "}
              {data.tools.oxlint}
            </p>
            <div style={{ overflowX: "auto" }}>
              <table>
                <caption>
                  Milliseconds per check, rounded to the nearest millisecond
                </caption>
                <thead>
                  <tr>
                    <th>Mode</th>
                    <th>Startup</th>
                    <th>Median edit</th>
                    <th>p95 edit</th>
                    <th>Passed</th>
                  </tr>
                </thead>
                <tbody>
                  {data.results.map((r) => (
                    <tr key={r.mode}>
                      <th scope="row">{r.mode}</th>
                      <td>{Math.round(r.startupMs)}</td>
                      <td>{Math.round(r.p50Ms)}</td>
                      <td>{Math.round(r.p95Ms)}</td>
                      <td>
                        {r.passed}/{data.trials}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <details>
              <summary>Artifact identifiers (SHA-256)</summary>
              {Object.entries(data.sha256).map(([key, value]) => (
                <p key={key} style={{ overflowWrap: "anywhere" }}>
                  {key}: <code>{value}</code>
                </p>
              ))}
            </details>
          </>
        )}
      </DocsBody>
    </DocsPage>
  );
}
