import { formatSkillUse, parseSkillUse } from "@tanstack/intent";
import { appendFileSync, readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import setup from "../skills/setup/SKILL.md" with { type: "text" };
import affected from "../skills/affected/SKILL.md" with { type: "text" };
import handoff from "../skills/handoff/SKILL.md" with { type: "text" };

const pkg = "@mwillbanks/bun-lsp-guardian";
const catalog = new Map(
  Object.entries({ setup, affected, handoff }).map(([name, content]) => [
    formatSkillUse(pkg, name),
    content,
  ]),
);
const ids = [...catalog.keys()];
const marker = "<!-- guardian-intent -->";
const instructions = [
  marker,
  "## Guardian skills",
  "",
  "Run `guardian skills list` to inspect the installed catalog.",
  ...ids.map((id) => "- `guardian skills load " + id + "`"),
].join("\n");

export function skills(args: string[], cwd: string): string {
  const [action, id] = args;
  if (action === "list" && args.length === 1) return ids.join("\n");
  if (action === "load" && id && args.length === 2) {
    parseSkillUse(id);
    const content = catalog.get(id);
    if (content) return content;
  }
  if (action === "setup" && args.length === 1) {
    const path = join(cwd, "AGENTS.md");
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isFile())
      throw Error("Expected a regular AGENTS.md file");
    const source = stat ? readFileSync(path, "utf8") : "";
    if (source.includes(marker)) {
      if (!source.includes(instructions))
        throw Error("Review modified Guardian guidance in AGENTS.md");
      return "Guardian guidance already installed";
    }
    appendFileSync(path, (source ? "\n\n" : "") + instructions + "\n", {
      flag: stat ? "a" : "wx",
    });
    return "Added Guardian guidance to AGENTS.md";
  }
  throw Error(
    "Use guardian skills list, load <exact Guardian skill ID>, or setup",
  );
}
