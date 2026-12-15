import { session } from "./workloads";
export type Row = {
  mode: string;
  action: string;
  ms: number;
  step: number;
  trial: number;
  bytes: number;
  suites?: number;
  valid?: boolean;
};
export const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
export function quantile(xs: number[], p: number) {
  if (!xs.length) throw Error("No observations");
  return [...xs].sort((a, b) => a - b)[
    Math.max(0, Math.ceil(p * xs.length) - 1)
  ];
}
export function savings(base: number[], candidate: number[]) {
  if (!base.length || base.length !== candidate.length)
    throw Error("Unpaired observations");
  let seed = 42;
  const samples = Array.from({ length: 2000 }, () => {
    let a = 0,
      b = 0;
    for (let i = 0; i < base.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const index = Math.floor((seed / 4294967296) * base.length);
      a += base[index];
      b += candidate[index];
    }
    return 1 - b / a;
  });
  return {
    gain: 1 - sum(candidate) / sum(base),
    low: quantile(samples, 0.025),
    high: quantile(samples, 0.975),
  };
}
export function summarize(raw: string) {
  const records = raw
    .trim()
    .split("\n")
    .map((s) => JSON.parse(s));
  const { metadata } = records.shift();
  if (!metadata || records.some((r) => r.error || r.valid === false))
    throw Error("Invalid or failed benchmark");
  const rows: Row[] = records.filter((r) => r.trial >= 0);
  const totals: number[][] = [];
  if (!Number.isSafeInteger(metadata.trials) || metadata.trials < 1)
    throw Error("Invalid trial count");
  for (const r of rows) {
    if (!["full-cli", "targeted-cli"].includes(r.mode) && metadata.artifact) {
      const id = r as Row & { artifact: string; testArtifact?: string };
      if (
        id.artifact !== metadata.artifact ||
        id.testArtifact !== metadata.testArtifact
      )
        throw Error("Mismatched benchmark build");
    }
  }
  const modes: string[] =
    metadata.modes ??
    (metadata.independent
      ? ["full-cli", "targeted-cli", "full", "source", "native"]
      : ["full", "source", "native"]);
  const summary = modes.map((mode) => {
    const group = rows.filter((r) => r.mode === mode);
    const starts = group.filter((r) => r.action === "cold");
    if (
      starts.some((r, i) => r.trial !== i) ||
      group.some(
        (r) => !Number.isFinite(r.ms) || r.ms < 0 || r.trial >= metadata.trials,
      )
    )
      throw Error("Invalid trial identity or duration");
    const cold = starts.map((r) => r.ms);
    if (
      cold.length !==
      (metadata.independent ? metadata.trials : Math.min(10, metadata.trials))
    )
      throw Error("Incomplete cold sample");
    const times = Array.from({ length: metadata.trials }, (_, trial) => {
      const run = group.filter((r) => r.trial === trial && r.action !== "cold");
      const expected = [...session, "noop", "burst", "full"];
      if (
        run.length !== expected.length ||
        run.some((r, i) => r.action !== expected[i] || r.step !== i || !r.valid)
      )
        throw Error("Incomplete trial");
      const shutdown =
        records.find((r) => r.mode === mode && r.iteration === trial)
          ?.shutdownMs ?? 0;
      if (!Number.isFinite(shutdown) || shutdown < 0)
        throw Error("Invalid shutdown duration");
      return (
        cold[trial % cold.length] +
        sum(run.slice(0, session.length).map((r) => r.ms)) +
        shutdown
      );
    });
    totals.push(times);
    const actions = Object.fromEntries(
      [...new Set(group.map((r) => r.action))].map((action) => {
        const values = group.filter((r) => r.action === action);
        const latencies = values.map((r) => r.ms);
        return [
          action,
          {
            n: values.length,
            p50: quantile(latencies, 0.5),
            p95: quantile(latencies, 0.95),
            meanBytes: sum(values.map((r) => r.bytes)) / values.length,
            meanSuites: values.every((r) => r.suites !== undefined)
              ? sum(values.map((r) => r.suites!)) / values.length
              : null,
          },
        ];
      }),
    );
    const cumulative = (name: string) => {
      const samples = rows.filter((r) => r.mode === name);
      const initial = quantile(
        samples.filter((r) => r.action === "cold").map((r) => r.ms),
        0.5,
      );
      let cost = initial;
      return session.map(
        (_, i) =>
          (cost +=
            sum(samples.filter((r) => r.step === i).map((r) => r.ms)) /
            metadata.trials),
      );
    };
    const baseline = cumulative(metadata.independent ? "targeted-cli" : "full"),
      current = cumulative(mode);
    const crossover = current.findIndex((_, i) =>
      current.slice(i).every((v, j) => v < baseline[i + j]),
    );
    return {
      mode,
      sessionMean: sum(times) / times.length,
      sessionP95: quantile(times, 0.95),
      sessionMedian: quantile(times, 0.5),
      observed: records
        .filter(
          (r) =>
            r.mode === mode &&
            r.resources &&
            (r.trial ?? r.iteration ?? 0) >= 0,
        )
        .map((r) => ({
          trial: r.trial ?? r.iteration ?? null,
          action: r.action ?? "session",
          ...r.resources,
        })),
      idleCpuSeconds: records.find(
        (r) => r.mode === mode && r.idleCpuSeconds !== undefined,
      )?.idleCpuSeconds,
      vsFull: savings(totals[0], times),
      vsTargeted:
        metadata.independent && totals.length > 1
          ? savings(totals[1], times)
          : undefined,
      breakEven: crossover < 0 ? null : crossover + 1,
      actions,
    };
  });
  const controls = summary.filter((item) =>
    metadata.independent
      ? ["full-cli", "targeted-cli"].includes(item.mode)
      : item.mode === "full",
  );
  const control = controls.reduce((a, b) =>
    a.sessionMedian < b.sessionMedian ? a : b,
  );
  const base = totals[modes.indexOf(control.mode)];
  const adoption = summary
    .filter((item) => ["source", "native"].includes(item.mode))
    .map((item) => {
      const interval = savings(base, totals[modes.indexOf(item.mode)]);
      const leafGain = 1 - item.actions.leaf.p50 / control.actions.leaf.p50;
      const sessionGain = 1 - item.sessionMedian / control.sessionMedian;
      const p95Ratio = item.sessionP95 / control.sessionP95;
      return {
        mode: item.mode,
        control: control.mode,
        interval,
        leafGain,
        sessionGain,
        p95Ratio,
        tailReview: Object.keys(item.actions).filter(
          (action) =>
            item.actions[action].p95 > 1.1 * control.actions[action].p95,
        ),
        qualified:
          !!metadata.independent &&
          metadata.trials >= 30 &&
          leafGain >= 0.25 &&
          sessionGain >= 0.15 &&
          interval.low > 0 &&
          p95Ratio <= 1.1,
        advisory: true,
        reason:
          "Timing qualification does not establish correctness or agent productivity.",
      };
    });
  const scheduling = modes.includes("serial")
    ? savings(totals[modes.indexOf("serial")], totals[modes.indexOf("native")])
    : undefined;
  return { metadata, summary, adoption, scheduling };
}
if (import.meta.main)
  console.log(
    JSON.stringify(summarize(await Bun.file(process.argv[2]).text()), null, 2),
  );
