import { expect, test } from "bun:test";
import {
  readSkill,
  skillCatalog,
  skillDigest,
} from "../../packages/guardian/src/intent";
import {
  SkillCache,
  type SkillSource,
} from "../../packages/guardian/src/mcp/skills";

test("Approve manifests per origin and retrieve only verified files on demand", async () => {
  const cache = new SkillCache();
  const entry = skillCatalog()[1]!;
  const { uri } = entry;
  const reference = new URL("references/example.md", uri).href;
  const bytes = new TextEncoder().encode("Résumé\n");
  const reads: string[] = [];
  const approvals: string[] = [];
  const source: SkillSource = {
    identity: "local",
    async get() {
      return entry;
    },
    async approve(skill) {
      approvals.push(skill.uri);
      return true;
    },
    async read(path) {
      reads.push(path);
      return path === reference ? bytes : readSkill(path);
    },
  };
  await expect(
    cache.load(source, entry, "references/example.md"),
  ).rejects.toThrow("Unlisted");
  expect(reads).toEqual([]);
  const text = await cache.load(source, uri);
  expect(await cache.load(source, entry)).toBe(text);
  expect(reads).toEqual([uri]);
  await cache.load({ ...source, identity: "remote" }, entry);
  entry.resources.push({
    uri: reference,
    size: bytes.length,
    digest: skillDigest(bytes),
  });
  expect(await cache.load(source, entry, "references/example.md")).toBe(
    "Résumé\n",
  );
  expect(reads).toEqual([uri, uri, reference]);
  expect(approvals).toHaveLength(3);
  await expect(
    cache.load(
      {
        ...source,
        identity: "other",
        async approve() {
          return false;
        },
      },
      entry,
    ),
  ).rejects.toThrow("denied");
  expect(reads).toHaveLength(3);
});

test("Refresh stale manifests and reject persistent mismatches", async () => {
  const entry = skillCatalog()[0]!;
  let refreshes = 0;
  const source: SkillSource = {
    identity: "local",
    async get() {
      refreshes++;
      return entry;
    },
    async approve() {
      return true;
    },
    async read(uri) {
      return readSkill(uri);
    },
  };
  for (const stale of [
    { ...entry, frontmatter: { ...entry.frontmatter, other: "unexpected" } },
    {
      ...entry,
      resources: entry.resources.map((file) => ({ ...file, size: 0 })),
    },
    {
      ...entry,
      resources: entry.resources.map((file) => ({
        ...file,
        digest: "sha256:incorrect",
      })),
    },
  ])
    expect(await new SkillCache().load(source, stale)).toContain(
      "Guardian setup",
    );
  expect(refreshes).toBe(3);
  await expect(
    new SkillCache().load(
      {
        ...source,
        async read() {
          return new Uint8Array();
        },
      },
      entry,
    ),
  ).rejects.toThrow("verification failed");
});
