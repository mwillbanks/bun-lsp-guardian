import { expect, test } from "bun:test";
import { Coordinator } from "../../packages/guardian/src/verification/coordinator";
import { planBatches } from "../../packages/guardian/src/test/runner";
import { guardProcess, remaining } from "../../packages/guardian/src/deadline";
import { coverage } from "../../packages/guardian/src/test/coverage";
import { classifyRun } from "../../packages/guardian/src/test/results";

const selected = ["a.test.ts", "b.test.ts"];
const xml =
  '<testsuites><testsuite file="a.test.ts"><testcase name="same"/></testsuite><testsuite file="b.test.ts"><testsuite><testcase name="same"><failure>雪&#10;second</failure></testcase></testsuite></testsuite></testsuites>';

test("cancelling a forced rerun leaves prior hermetic evidence unverified", async () => {
  const start = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const coordinator = new Coordinator(
    "/",
    {
      scan: () => ({
        fingerprint: "v",
        files: new Map([["a.test.ts", "a"]]),
        tests: ["a.test.ts"],
      }),
      graph: () => ({ edges: new Map(), uncertain: new Set() }),
      clock: () => 0,
      execute: async () => {
        if (++calls === 2) {
          start.resolve();
          await release.promise;
        }
        return {
          status: "PASS",
          outcomes: new Map([["a.test.ts", "passed"]]),
          failures: [],
        };
      },
    },
    { hermetic: true },
  );
  try {
    await coordinator.verify({ kind: "status" });
    const controller = new AbortController();
    const forced = coordinator.verify({
      kind: "run",
      signal: controller.signal,
    });
    await start.promise;
    controller.abort();
    release.resolve();
    await expect(forced).rejects.toThrow();
    expect(
      (await coordinator.verify({ kind: "status" })).executedFiles,
    ).toEqual(["a.test.ts"]);
  } finally {
    release.resolve();
    await coordinator.close();
  }
});

test("batch capacity preserves order, argv boundaries and single-process requirements", () => {
  const paths = ["aa", "雪", "cc"];
  const bytes = () => 11;
  expect(planBatches(paths, bytes, 22, new Map(), false)).toEqual([
    ["aa", "雪"],
    ["cc"],
  ]);
  expect(
    planBatches(
      paths,
      bytes,
      33,
      new Map([
        ["aa", 19000],
        ["雪", 2000],
      ]),
      false,
    ),
  ).toEqual([["aa"], ["雪", "cc"]]);
  expect(() => planBatches(paths, bytes, 22, new Map(), true)).toThrow(
    "single process",
  );
  expect(() => planBatches(paths, bytes, 10, new Map(), false)).toThrow(
    "argv capacity",
  );
  expect(() =>
    planBatches([...paths, "aa"], bytes, 66, new Map(), false),
  ).toThrow("Duplicate");
  expect(remaining(2001, 55000, 1000)).toBe(1);
  expect(() => remaining(2000, 55000, 1000)).toThrow("deadline");
  expect(remaining(90000, 55000, 0)).toBe(55000);
});

test("partial failing reports cannot verify selected files", async () => {
  const files = [...selected, "c.test.ts"];
  const partial = classifyRun({ selected: files, xml, exitCode: 1 });
  expect(partial.status).toBe("ERROR");
  expect(partial.outcomes.size).toBe(0);
  expect(partial.reason).toContain("Incomplete JUnit");
  const coordinator = new Coordinator("/", {
    scan: () => ({
      fingerprint: "v",
      files: new Map(files.map((file) => [file, file])),
      tests: files,
    }),
    graph: () => ({ edges: new Map(), uncertain: new Set() }),
    clock: () => 0,
    execute: async () => partial,
  });
  try {
    expect(await coordinator.verify({ kind: "status" })).toMatchObject({
      status: "ERROR",
      verifiedGeneration: null,
      pending: 3,
      passingFiles: 0,
      executedFiles: [],
    });
  } finally {
    await coordinator.close();
  }
});

test("process deadline and cancellation release inherited pipes after exit", async () => {
  for (const live of [true, false])
    for (const reason of ["timeout", "cancelled"] as const) {
      let killed = 0,
        cancelled = 0;
      const exit = Promise.withResolvers<number>();
      if (!live) exit.resolve(0);
      const pipe = () =>
        new ReadableStream<Uint8Array>({
          cancel() {
            cancelled++;
            // The pipe owner never acknowledges cancellation.
            return new Promise<void>(() => {});
          },
        });
      const child = {
        stdout: pipe(),
        stderr: pipe(),
        exitCode: live ? null : 0,
        signalCode: null,
        exited: exit.promise,
        kill() {
          killed++;
          exit.resolve(137);
        },
      };
      const controller = new AbortController();
      let fire: (() => void) | undefined;
      const running = guardProcess(child, 77, controller.signal, {
        schedule: (callback, ms) => {
          expect(ms).toBe(77);
          fire = callback;
          return () => {
            fire = undefined;
          };
        },
      });
      if (reason === "timeout") fire!();
      else controller.abort();
      expect((await running).termination).toBe(reason);
      expect(fire).toBeUndefined();
      expect(killed).toBe(live ? 1 : 0);
      expect(cancelled).toBe(2);
      expect(child.stdout.locked).toBeFalse();
      expect(child.stderr.locked).toBeFalse();
    }
});

test("runner infrastructure failures do not credit partial evidence", () => {
  const evidence = { selected, xml, exitCode: 1, signal: "SIGKILL" };
  for (const termination of ["timeout", "cancelled", "external"] as const) {
    const result = classifyRun({ ...evidence, termination });
    expect(result.reason).toContain(termination);
    expect(result.status).toBe("ERROR");
    expect(result.outcomes.size).toBe(0);
    expect(result.failures).toEqual([]);
  }
  const missing = classifyRun({
    selected,
    exitCode: 1,
    output: "x".repeat(20000),
  });
  expect(classifyRun({ selected, xml, exitCode: 127 }).status).toBe("ERROR");
  expect(missing.status).toBe("ERROR");
  expect(missing.reason).toContain("Missing JUnit");
  expect(missing.reason!.length).toBeLessThan(10000);
  expect(classifyRun({ selected, xml, exitCode: 1 }).status).toBe("FAIL");
});

test("duplicate cases and incomplete file counts cannot claim success", () => {
  const one = '<testcase name="same"/>';
  for (const suite of [
    '<testsuite file="a.test.ts">' + one + one + "</testsuite>",
    '<testsuite tests="2" file="a.test.ts">' + one + "</testsuite>",
  ])
    expect(
      classifyRun({ selected: [selected[0]], xml: suite, exitCode: 0 }).status,
    ).toBe("ERROR");
});

test("coverage requires complete records and combines line hits across batches", () => {
  const report = "SF:a\nDA:1,1\nLF:2\nend_of_record\n";
  expect(coverage({ report }).complete).toBe(false);
  expect(
    coverage({
      report:
        "SF:a\nDA:2,0\nend_of_record\nSF:a\nDA:2,1\nDA:3,0\nend_of_record",
    }).uncoveredLines,
  ).toEqual({ a: [3] });
});

test("nested duplicate names retain the correct failure and line breaks", () => {
  const result = classifyRun({ selected, xml, exitCode: 1 });
  expect(result.failures).toEqual([
    { file: selected[1], line: 0, test: "same", message: "雪\nsecond" },
  ]);
  expect(result.outcomes.get(selected[0])).toBe("passed");
});

test("missing, malformed, skipped and partial evidence cannot pass", () => {
  for (const report of [
    undefined,
    "",
    "<testsuites>",
    "<testsuite/>",
    '<testsuite file="a.test.ts"><testcase/></testsuite>',
    xml.replace(/<failure>.*<\/failure>/, "<skipped/>"),
  ]) {
    for (const exitCode of [0, 1])
      expect(classifyRun({ selected, xml: report, exitCode }).status).not.toBe(
        "PASS",
      );
  }
});

test("an all-skipped file is not evidence of execution", () => {
  const result = classifyRun({
    selected: ["a.test.ts"],
    xml: '<testsuite file="a.test.ts"><testcase><skipped/></testcase></testsuite>',
    exitCode: 0,
  });
  expect(result.outcomes.get("a.test.ts")).toBe("skipped");
  expect(result.status).toBe("ERROR");
});

test("signal and import or hook failure survive a passing sibling", () => {
  const report =
    '<testsuite file="a.test.ts"><testcase name="ok"/></testsuite>';
  for (const output of ["SyntaxError", "beforeAll failed", "module crashed"]) {
    const result = classifyRun({ selected, xml: report, exitCode: 1, output });
    expect(result.status).toBe("FAIL");
    expect(result.failures[0].message).toContain(output);
    expect(result.outcomes.size).toBe(0);
  }
  expect(
    classifyRun({ selected, xml: report, exitCode: 0, signal: "SIGTERM" })
      .status,
  ).toBe("ERROR");
});
