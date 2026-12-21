interface CoverageRequest {
  report?: string;
  sources?: string[];
  normalize?: (path: string) => string;
}
export function coverage({
  report,
  sources = [],
  normalize = (path) => path,
}: CoverageRequest) {
  const hits = new Map<string, Map<number, number>>();
  let current: string | undefined;
  let valid = !!report;
  const lines = new Set<number>();
  let declared: number | undefined;
  for (const line of report?.split(/\r?\n/) ?? []) {
    if (line.startsWith("SF:")) {
      if (current) valid = false;
      lines.clear();
      declared = undefined;
      current = normalize(line.slice(3));
      if (!hits.has(current)) hits.set(current, new Map());
    } else if (line.startsWith("DA:")) {
      const [, number, count] = /^DA:(\d+),(\d+)(?:,.*)?$/.exec(line) ?? [];
      if (!current || !Number(number) || !count) {
        valid = false;
        continue;
      }
      lines.add(+number);
      const values = hits.get(current)!;
      values.set(+number, (values.get(+number) ?? 0) + Number(count));
    } else if (line.startsWith("LF:")) {
      if (!current || declared !== undefined || !/^LF:\d+$/.test(line))
        valid = false;
      declared = Number(line.slice(3));
    } else if (line === "end_of_record") {
      if (!current || (declared !== undefined && declared !== lines.size))
        valid = false;
      current = undefined;
    }
  }
  if (current || !valid) hits.clear();
  const unmeasuredFiles = sources.filter((file) => !hits.get(file)?.size);
  const uncoveredLines = Object.fromEntries(
    [...hits]
      .filter(
        ([file, values]) =>
          values.size && (!sources.length || sources.includes(file)),
      )
      .map(([file, values]) => [
        file,
        [...values]
          .filter(([, n]) => !n)
          .map(([n]) => n)
          .sort((a, b) => a - b),
      ]),
  );
  return {
    uncoveredLines,
    unmeasuredFiles,
    complete: !!Object.keys(uncoveredLines).length && !unmeasuredFiles.length,
  };
}
