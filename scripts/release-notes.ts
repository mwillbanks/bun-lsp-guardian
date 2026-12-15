import manifest from "../packages/guardian/package.json" with { type: "json" };

import releaseConfig from "../release-please-config.json" with { type: "json" };

interface Section {
  heading: string;
  body: string;
}

const component = releaseConfig.packages["packages/guardian"].component;
const releasedPattern =
  /^\[(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)\] - (\d{4}-\d{2}-\d{2})$/;

export function isValidDate(date: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return false;
  const [, year, month, day] = match;
  const parsed = new Date(
    Date.UTC(Number(year), Number(month) - 1, Number(day)),
  );
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.getUTCFullYear() === Number(year) &&
    parsed.getUTCMonth() === Number(month) - 1 &&
    parsed.getUTCDate() === Number(day)
  );
}

export function extractBullets(body: string): string[] {
  const bullets: string[] = [];
  let current = -1;
  for (const line of body.split("\n")) {
    if (/^#{1,6} /.test(line) || !line.trim()) {
      current = -1;
    } else if (line.startsWith("- ")) {
      bullets.push(line);
      current = bullets.length - 1;
    } else if (current >= 0) {
      bullets[current] += ` ${line.trim()}`;
    }
  }
  return bullets;
}

export function parseSections(markdown: string): Section[] {
  const headings = [...markdown.matchAll(/^## (.+)$/gm)];
  return headings.map((heading, index) => ({
    heading: heading[1]?.trim() ?? "",
    body: markdown
      .slice(heading.index + heading[0].length, headings[index + 1]?.index)
      .trim(),
  }));
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function compareVersions(
  left: readonly number[],
  right: readonly number[],
): number {
  for (const [index, value] of left.entries()) {
    const difference = value - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

async function readSections(path: string): Promise<Section[]> {
  const markdown = await Bun.file(new URL(path, import.meta.url)).text();
  return parseSections(markdown);
}

async function check(): Promise<void> {
  const manifestFile = JSON.parse(
    await Bun.file(
      new URL("../.release-please-manifest.json", import.meta.url),
    ).text(),
  ) as Record<string, string>;
  const manifestVersion = manifestFile["packages/guardian"];
  if (manifestVersion !== manifest.version) {
    throw new Error(
      "Release Please manifest version must match packages/guardian/package.json.",
    );
  }

  const changelog = await readSections("../packages/guardian/CHANGELOG.md");
  if (changelog[0]?.heading !== "[Unreleased]") {
    throw new Error("CHANGELOG.md must start with an [Unreleased] section.");
  }
  const released = changelog.slice(1);
  const versions: number[][] = [];
  for (const section of released) {
    const match = releasedPattern.exec(section.heading);
    if (!match) {
      throw new Error(
        `CHANGELOG.md heading must match "[X.Y.Z] - YYYY-MM-DD": ${section.heading}`,
      );
    }
    const [, major, minor, patch, date] = match;
    if (!date || !isValidDate(date)) {
      throw new Error(`CHANGELOG.md heading has an invalid date: ${date}`);
    }
    if (!/^- /m.test(section.body)) {
      throw new Error(
        `CHANGELOG.md section ${section.heading} must contain entries.`,
      );
    }
    versions.push([Number(major), Number(minor), Number(patch)]);
  }
  for (const [index, version] of versions.entries()) {
    const next = versions[index + 1];
    if (next && compareVersions(version, next) <= 0) {
      throw new Error(
        "CHANGELOG.md released versions must be in descending order.",
      );
    }
  }
  const newest = versions[0]?.map((part) => part.toString()).join(".");
  if (newest !== manifest.version) {
    throw new Error(
      "Newest CHANGELOG.md release must match the package version; the release plugin stamps [Unreleased] on the release candidate.",
    );
  }

  const docs = await readSections("../apps/docs/content/releases.md");
  if (docs[0]?.heading !== "[Unreleased]") {
    throw new Error(
      "Docs release notes must start with an [Unreleased] section.",
    );
  }
  const docsReleased = docs.slice(1);
  if (docsReleased.length !== released.length) {
    throw new Error(
      "Docs release notes must mirror every released CHANGELOG.md section.",
    );
  }
  for (const [index, section] of released.entries()) {
    const page = docsReleased[index];
    if (!page || page.heading !== section.heading) {
      throw new Error(
        `Docs release notes heading must mirror CHANGELOG.md: ${section.heading}`,
      );
    }
    const pageBody = normalize(page.body);
    for (const bullet of extractBullets(section.body)) {
      if (!pageBody.includes(normalize(bullet))) {
        throw new Error(
          `Docs release notes section ${section.heading} must include every CHANGELOG.md entry.`,
        );
      }
    }
  }
  const docsUnreleased = normalize(docs[0].body);
  const bullets = extractBullets(changelog[0].body);
  for (const bullet of bullets) {
    if (!docsUnreleased.includes(normalize(bullet))) {
      throw new Error(
        "Docs release notes [Unreleased] must include every CHANGELOG.md entry.",
      );
    }
  }
}

async function render(tag: string | undefined): Promise<void> {
  if (tag !== `${component}-v${manifest.version}`) {
    throw new Error(
      "Tag does not match the Guardian release component and version.",
    );
  }
  const changelog = await readSections("../packages/guardian/CHANGELOG.md");
  const matching = changelog
    .slice(1)
    .find((candidate) =>
      candidate.heading.startsWith(`[${manifest.version}] - `),
    );
  if (!matching) {
    throw new Error(
      "Add reviewed release notes to CHANGELOG.md before release.",
    );
  }
  const match = releasedPattern.exec(matching.heading);
  if (!match) {
    throw new Error(
      `CHANGELOG.md heading must match "[X.Y.Z] - YYYY-MM-DD": ${matching.heading}`,
    );
  }
  if (!matching.body) throw new Error("Release notes must not be empty.");
  const [, major, minor, patch, date] = match;
  if (!date || !isValidDate(date)) {
    throw new Error(`CHANGELOG.md heading has an invalid date: ${date}`);
  }
  console.log(`## ${major}.${minor}.${patch} - ${date}\n\n${matching.body}`);
}

if (import.meta.main) {
  const command = Bun.argv[2];
  if (command === "check") {
    await check();
  } else if (command === "render") {
    await render(Bun.argv[3]);
  } else {
    throw new Error("Usage: bun scripts/release-notes.ts check | render <tag>");
  }
}
