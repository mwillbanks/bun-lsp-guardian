import { isDeepStrictEqual } from "node:util";
import {
  parseFrontmatter,
  readSkill,
  skillCatalog,
  skillDigest,
  type SkillEntry,
} from "../intent";

const complete = {
  resultType: "complete",
  ttlMs: 300000,
  cacheScope: "public",
};
const root = "skill://guardian";

function page<T>(items: T[], cursor: unknown, key: string) {
  const offset = cursor === undefined ? 0 : 2;
  if (offset && (cursor !== key + ":2" || items.length <= offset))
    throw new RangeError("Invalid Guardian cursor");
  return {
    ...complete,
    items: items.slice(offset, offset + 2),
    ...(items.length > offset + 2 ? { nextCursor: key + ":2" } : {}),
  };
}

export function skillRequest(
  method: string,
  params: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const { uri, cursor } = params;
  switch (method) {
    case "resources/templates/list":
      if (cursor !== undefined) throw new RangeError("Invalid Guardian cursor");
      return { ...complete, resourceTemplates: [] };
    case "skills/list": {
      const { items, ...metadata } = page(skillCatalog(), cursor, method);
      return { ...metadata, skills: items };
    }
    case "skills/get": {
      const skill = skillCatalog().find((entry) => entry.uri === uri);
      if (!skill) throw new RangeError("Unknown Guardian skill");
      return { ...complete, skill };
    }
    case "resources/read": {
      if (typeof uri !== "string") throw new RangeError("Missing skill URI");
      const text = new TextDecoder().decode(readSkill(uri));
      return {
        ...complete,
        contents: [{ uri, mimeType: "text/markdown", text }],
      };
    }
    case "resources/list":
    case "resources/directory/read": {
      const directory = method === "resources/directory/read";
      const children = skillCatalog().flatMap((entry) => {
        const parent = new URL(".", entry.uri).href.slice(0, -1);
        if (directory && uri === root)
          return [
            {
              uri: parent,
              name: entry.frontmatter.name,
              mimeType: "inode/directory",
            },
          ];
        if (directory && parent !== uri) return [];
        return [
          {
            uri: entry.uri,
            name: directory ? "SKILL.md" : entry.frontmatter.name,
            mimeType: "text/markdown",
          },
        ];
      });
      if (!children.length) throw new RangeError("Unknown Guardian directory");
      const { items, ...metadata } = page(
        children,
        cursor,
        directory ? String(uri) : method,
      );
      return { ...metadata, resources: items };
    }
    default:
      return undefined;
  }
}

export interface SkillSource {
  identity: string;
  get(uri: string): Promise<SkillEntry>;
  read(uri: string): Promise<Uint8Array>;
  approve(entry: SkillEntry): Promise<boolean>;
}

// Session-local only. Never persist bodies into a host's skill search path.
export class SkillCache {
  private readonly accepted = new Map<
    string,
    { manifest: SkillEntry; files: Map<string, string> }
  >();

  async load(
    source: SkillSource,
    entry: SkillEntry | string,
    relative = "SKILL.md",
  ): Promise<string> {
    const uri = typeof entry === "string" ? entry : entry.uri;
    const key = JSON.stringify([source.identity, uri]);
    const target = new URL(relative, uri).href;
    let manifest = structuredClone(
      typeof entry === "string" ? await source.get(uri) : entry,
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      let current = this.accepted.get(key);
      if (!current || !isDeepStrictEqual(current.manifest, manifest)) {
        this.accepted.delete(key);
        const base = new URL(".", uri).href;
        if (
          manifest.uri !== uri ||
          !uri.endsWith("/SKILL.md") ||
          !Array.isArray(manifest.resources) ||
          !manifest.resources.some((file) => file.uri === uri) ||
          new Set(manifest.resources.map((file) => file.uri)).size !==
            manifest.resources.length ||
          manifest.resources.some(
            (file) =>
              !file.uri.startsWith(base) || new URL(file.uri).href !== file.uri,
          )
        )
          throw new Error("Invalid Guardian manifest");
        current = undefined;
      }
      const file = manifest.resources.find((item) => item.uri === target);
      if (!file) throw new Error("Unlisted skill resource");
      if (!current) {
        if (!(await source.approve(structuredClone(manifest))))
          throw new Error("Skill approval denied");
        current = { manifest, files: new Map() };
        this.accepted.set(key, current);
      }
      const cached = current.files.get(target);
      if (cached !== undefined) return cached;
      const bytes = await source.read(target);
      if (
        bytes.byteLength === file.size &&
        skillDigest(bytes) === file.digest
      ) {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        if (
          target !== uri ||
          isDeepStrictEqual(parseFrontmatter(uri, text), manifest.frontmatter)
        ) {
          current.files.set(target, text);
          return text;
        }
      }
      this.accepted.delete(key);
      if (!attempt) manifest = structuredClone(await source.get(uri));
    }
    throw new Error("Skill verification failed");
  }
}
