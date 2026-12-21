export const site = {
  name: "Bun LSP Guardian",
  url: "https://mwillbanks.github.io/bun-lsp-guardian/",
  repository: "https://github.com/mwillbanks/bun-lsp-guardian",
  description:
    "Bun LSP Guardian is a local MCP server that shares affected Bun tests, TypeScript checks and Bun lint results across coding agents.",
} as const;
export const pages = Object.entries({
  index: "Bun LSP Guardian",
  setup: "Get started",
  clients: "Connect your editor",
  verify: "Verify a change",
  coverage: "Check coverage",
  handoff: "Share a result",
  reference: "Tools and settings",
  ownership: "How shared verification works",
  troubleshooting: "Troubleshoot checks",
  benchmarks: "Benchmark methodology",
  releases: "Release notes",
}).map(([name, title]) => ({
  slug: name === "index" ? "" : name,
  file: name + ".md",
  title:
    name === "index"
      ? "Bun LSP Guardian · Shared verification for coding agents"
      : title + " · " + site.name,
}));
export function normalizeBase(value: string): string {
  if (!/^\/(?:[a-zA-Z0-9_-]+\/)*$/.test(value)) {
    throw new Error(
      "Docs base must start and end with / and contain only path segments.",
    );
  }
  return value;
}

export function pagePath(base: string, slug: string): string {
  return `${base}${slug ? `${slug}/` : ""}`;
}
