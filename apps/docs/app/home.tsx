import { useState } from "react";
import { useTheme } from "next-themes";
import { useSearchContext } from "fumadocs-ui/contexts/search";
import {
  ArrowRight,
  Menu,
  Copy,
  Check,
  Search,
  Sun,
  Moon,
  Laptop,
  CodeXml,
  Share2,
} from "lucide-react";
import { site, sitePath } from "../lib/site.ts";
import data from "../src/benchmark.json";

function Github() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M12 .5a11.7 11.7 0 0 0-3.7 22.8c.6.1.8-.3.8-.6v-2.2c-3.3.7-4-1.4-4-1.4-.5-1.4-1.3-1.8-1.3-1.8-1.1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.7 1.3 3.4 1 .1-.7.4-1.3.8-1.6-2.6-.3-5.4-1.3-5.4-5.8 0-1.3.5-2.4 1.2-3.2-.1-.3-.5-1.5.2-3.2 0 0 1-.3 3.3 1.2a11 11 0 0 1 6 0C17.5 4.7 18.5 5 18.5 5c.7 1.7.3 2.9.2 3.2.8.8 1.2 1.9 1.2 3.2 0 4.5-2.8 5.5-5.4 5.8.5.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A11.7 11.7 0 0 0 12 .5Z" />
    </svg>
  );
}
const command = "bun install -g @mwillbanks/bun-lsp-guardian";
const paths = [
  ["clients", "Connect your editor", Laptop],
  ["verify", "Verify a change", CodeXml],
  ["handoff", "Share a result", Share2],
] as const;
const native = data.results.find((r) => r.mode === "native")!;
const cli = data.results.find((r) => r.mode === "targeted-cli")!;
const max = Math.max(native.p50Ms, cli.p50Ms);
export function Home() {
  const [menu, setMenu] = useState(false);
  const [message, setMessage] = useState("");
  const { setOpenSearch } = useSearchContext();
  const { resolvedTheme, setTheme } = useTheme();
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setMessage("Copied");
    } catch {
      setMessage("Select the command to copy it manually.");
    }
  }
  return (
    <div className="landing">
      <header>
        <a href={sitePath("/")} className="brand">
          <img
            src={sitePath("/assets/logo.svg")}
            alt=""
            width="48"
            height="60"
          />
          {site.name}
        </a>
        <button
          className="hamburger"
          aria-expanded={menu}
          aria-controls="links"
          aria-label="Menu"
          onClick={() => setMenu(!menu)}
        >
          <Menu />
        </button>
        <nav id="links" aria-label="Main" data-open={menu}>
          <a href={sitePath("/setup/")}>Docs</a>
          <a href={sitePath("/benchmarks/")}>Benchmarks</a>
          <a href={site.repository} aria-label="GitHub">
            <Github />
          </a>
          <button
            aria-label="Toggle theme"
            onClick={() =>
              setTheme(resolvedTheme === "dark" ? "light" : "dark")
            }
          >
            <Sun className="night" />
            <Moon className="day" />
          </button>
        </nav>
        <button
          className="lookup"
          aria-label="Search docs"
          onClick={() => setOpenSearch(true)}
        >
          <Search />
          <span>Search docs</span>
          <kbd>⌘ K</kbd>
        </button>
      </header>
      <main>
        <section className="intro">
          <div className="pitch">
            <p className="kicker">Guardian MCP　/　Bun + TypeScript</p>
            <h1>
              Verify once.
              <br />
              <span>Share the evidence.</span>
            </h1>
            <p>
              Guardian is an MCP server for coding agents. Run affected Bun
              tests, TypeScript and Bun lint once. Let teammates reuse the
              result while the inputs stay the same.
            </p>
            <div className="actions">
              <a href={sitePath("/setup/")}>
                Get started <ArrowRight />
              </a>
              <a href={site.repository}>
                <Github /> GitHub
              </a>
            </div>
            <div className="command">
              <span aria-hidden="true">$</span>
              <code tabIndex={0} aria-label="Install Guardian globally">
                {command}
              </code>
              <button aria-label="Copy install command" onClick={copy}>
                {message === "Copied" ? <Check /> : <Copy />}
              </button>
            </div>
            <small role="status">
              {message || "Install once for all your Bun projects."}
            </small>
          </div>
          <img
            className="warden"
            width="1474"
            height="1002"
            src={sitePath("/assets/hero.svg")}
            alt="The armored jackal routes a diagnostic from its shoulder to the editor."
          />
        </section>
        <section className="relay" aria-labelledby="relay-title">
          <h2 id="relay-title">Three agents. One verification owner.</h2>
          <ol>
            <li>
              <strong>01 · Implement</strong>
              <p>
                Finish related edits. Ask for earlier feedback only when it
                changes your next step.
              </p>
            </li>
            <li>
              <strong>02 · Review</strong>
              <p>
                Reuse the matching result instead of rerunning tests or reading
                another log.
              </p>
            </li>
            <li>
              <strong>03 · Sign off</strong>
              <p>
                Check the integrated workspace. A change invalidates evidence
                that depends on it.
              </p>
            </li>
          </ol>
          <p>
            Across 66 matched OpenCode successes, managed teams used{" "}
            <b>42.5% less model input</b> and <b>26.6% less agent time</b>.
            Native teams passed 70 of 70 attempts. Managed teams passed 66.{" "}
            <a href={sitePath("/benchmarks/")}>See the four missed handoffs</a>
          </p>
        </section>
        <section className="comparison">
          <h2>Warm checks on a single edit</h2>
          <p>
            {native.startupSuites.toLocaleString("en-US")} suites · Median warm
            edit · Lower is better
          </p>
          <div className="bars">
            {[native, cli].map((row) => (
              <div key={row.mode}>
                <span>
                  {row === native ? "Native Guardian" : "Targeted CLI"}
                </span>
                <i style={{ width: (row.p50Ms / max) * 100 + "%" }} />
                <span>{Math.round(row.p50Ms)} ms</span>
              </div>
            ))}
          </div>
          <a href={sitePath("/benchmarks/")}>
            See methodology <ArrowRight />
          </a>
        </section>
        <nav className="guides" aria-label="Guides">
          {paths.map(([slug, label, Icon]) => (
            <a key={slug} href={sitePath("/" + slug + "/")}>
              <Icon />
              {label}
              <ArrowRight />
            </a>
          ))}
        </nav>
      </main>
    </div>
  );
}
