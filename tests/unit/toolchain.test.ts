import { expect, test } from "bun:test";
import { devDependencies, packageManager } from "../../package.json";
import docs from "../../apps/docs/package.json";

type Step = { uses?: string; with?: Record<string, unknown> };

async function workflow(name: string) {
  const file = new URL(`../../.github/workflows/${name}.yml`, import.meta.url);
  return Bun.YAML.parse(await Bun.file(file).text()) as {
    jobs: Record<string, { steps?: Step[] }>;
  };
}

test("docs, Docker and CI use the workspace Bun and compiler pins", async () => {
  const bun = devDependencies["@types/bun"];
  expect(packageManager).toBe(`bun@${bun}`);
  expect(docs.packageManager).toBe(packageManager);
  const image = await Bun.file(
    new URL("../../docker/guardian.Dockerfile", import.meta.url),
  ).text();
  expect(image).toContain(`FROM oven/bun:${bun}\n`);
  expect(image).toContain(`typescript@${devDependencies.typescript}`);
  for (const name of ["checks", "docs", "qualification", "release"]) {
    const { jobs } = await workflow(name);
    const installs = Object.values(jobs)
      .flatMap((job) => job.steps ?? [])
      .filter((step) => step.uses?.startsWith("oven-sh/setup-bun@"));
    expect(installs.length).toBeGreaterThan(0);
    for (const step of installs) expect(step.with?.["bun-version"]).toBe(bun);
  }
});

test("npm dry run and publish both use Node 26 without automatic caching", async () => {
  const { jobs } = await workflow("release");
  for (const job of [jobs.prepare, jobs.publish]) {
    const setup = job.steps?.find((step) =>
      step.uses?.startsWith("actions/setup-node@"),
    );
    expect(setup?.with).toMatchObject({
      "node-version": 26,
      "package-manager-cache": false,
    });
  }
});
