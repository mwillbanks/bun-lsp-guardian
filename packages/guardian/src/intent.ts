import { formatSkillUse, parseSkillUse } from "@tanstack/intent";
import {
  writeFileSync,
  appendFileSync,
  readFileSync,
  lstatSync,
} from "node:fs";
import { join } from "node:path";
import setup from "../skills/setup/SKILL.md" with { type: "text" };
import affected from "../skills/affected/SKILL.md" with { type: "text" };
import handoff from "../skills/handoff/SKILL.md" with { type: "text" };

const pkg = "@mwillbanks/bun-lsp-guardian";
const bundled = Object.entries({ setup, affected, handoff });
const catalog = new Map(
  bundled.map(([name, content]) => [formatSkillUse(pkg, name), content]),
);
const ids = [...catalog.keys()];
export interface SkillEntry {
  uri: string;
  frontmatter: Record<string, unknown> & { name: string; description: string };
  resources: { uri: string; digest: string; size: number }[];
}

export function parseFrontmatter(
  uri: string,
  content: string,
): SkillEntry["frontmatter"] {
  const yaml = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)?.[1];
  const fields = yaml && Bun.YAML.parse(yaml);
  if (
    !fields ||
    typeof fields !== "object" ||
    !("name" in fields) ||
    typeof fields.name !== "string" ||
    !fields.name ||
    new URL(uri).pathname.split("/").at(-2) !== fields.name ||
    !("description" in fields) ||
    typeof fields.description !== "string" ||
    !fields.description
  )
    throw new RangeError("Invalid Guardian skill frontmatter");
  return fields as SkillEntry["frontmatter"];
}

export function skillDigest(bytes: Uint8Array): string {
  return "sha256:" + new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

const bodies = new Map<string, string>(
  bundled.map(
    ([name, body]) => ["skill://guardian/" + name + "/SKILL.md", body] as const,
  ),
);

export function readSkill(uri: string): Uint8Array {
  const body = bodies.get(uri);
  if (!body) throw new RangeError("Unknown Guardian skill");
  return new TextEncoder().encode(body);
}

export function skillCatalog(): SkillEntry[] {
  return Array.from(bodies, ([uri, body]) => {
    const bytes = readSkill(uri);
    return {
      uri,
      frontmatter: parseFrontmatter(uri, body),
      resources: [{ uri, digest: skillDigest(bytes), size: bytes.byteLength }],
    };
  });
}

const marker = "<!-- guardian-intent -->";
const instructions = [
  marker,
  "## Guardian skills",
  "",
  "Finish related edits before verification. Check early only when feedback changes the next decision or a project gate requires it.",
  "Reuse verified evidence only for current matching requirements and scope. Do not poll, reconfirm, or discover tools or skills routinely.",
  "When host-managed verification is active, rely on it at handoff and finalization. Otherwise, when a handoff requires evidence or work ends, call get_status once with scope affected, all changed files and brief true.",
  "The lead checks the integrated workspace only when required. Never promote affected PASS to workspace PASS. Repair failures and report incomplete checks.",
].join("\n");
const previous = [
  marker,
  "## Guardian skills",
  "",
  "Reuse verified evidence for matching scope. After coherent edits call get_status with scope affected, all changed files and brief true. Return only the brief text. Do not reconfirm current matching evidence.",
  "Request details only on failure. Never promote affected results to workspace results.",
  "Unrelated workspace checks can remain pending. Load Guardian skills on demand.",
].join("\n");
const legacy = [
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
      const start = source.indexOf(marker);
      const newline = source.includes("\r\n") ? "\r\n" : "\n";
      const installed = [instructions, previous, legacy]
        .map((block) => block.replaceAll("\n", newline))
        .find(
          (block) =>
            (start === 0 || source[start - 1] === "\n") &&
            (source.slice(start) === block ||
              source.startsWith(block + newline, start)),
        );
      if (!installed || source.indexOf(marker, start + marker.length) !== -1)
        throw Error("Review modified Guardian guidance in AGENTS.md");
      const updated = instructions.replaceAll("\n", newline);
      if (installed === updated) return "Guardian guidance already installed";
      writeFileSync(path, source.replace(installed, updated));
      return "Updated Guardian guidance in AGENTS.md";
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
