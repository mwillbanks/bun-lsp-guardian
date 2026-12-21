import { dirname, join, relative, resolve } from "node:path";
import { readFileSync, statSync } from "node:fs";
import type { Diagnostic } from "./providers";
import { lintExclusions, outside } from "../workspace/inventory";

export const lintArgs = [
  "lint",
  "--no-script",
  "--format=json",
  ...lintExclusions.flatMap((pattern) => ["--ignore-pattern", pattern]),
  ".",
];

// Git metadata is outside the source inventory. Linked worktrees store
// info/exclude in their common repository, not beside the checkout's HEAD.
export function gitExcludes(root = process.cwd()) {
  for (let dir = root; ; dir = dirname(dir)) {
    let git = join(dir, ".git");
    const marker = statSync(git, { throwIfNoEntry: false });
    if (marker) {
      if (marker.isFile()) {
        const ref = /^gitdir: (.+)$/.exec(readFileSync(git, "utf8").trim());
        if (!ref) throw Error("Invalid Git directory reference");
        git = resolve(dir, ref[1]);
      }
      const common = join(git, "commondir");
      if (statSync(common, { throwIfNoEntry: false })?.isFile())
        git = resolve(git, readFileSync(common, "utf8").trim());
      const path = join(git, "info", "exclude");
      const file = statSync(path, { bigint: true, throwIfNoEntry: false });
      return (
        file &&
        [path, file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs].join(
          ":",
        )
      );
    }
    if (dir === dirname(dir)) return;
  }
}

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw Error("Incomplete or inconsistent Bun lint report");
}

export function parseLint(stdout: string, exit: number) {
  requireValid(exit === 0 || exit === 1);
  const report = JSON.parse(stdout);
  const diagnostics: Diagnostic[] = [];
  const paths = new Set<string>();
  function pathOf(name: unknown) {
    requireValid(typeof name === "string" && name.trim());
    const path = relative(process.cwd(), resolve(name)).replaceAll("\\", "/");
    requireValid(!outside(path));
    return path;
  }
  function add(
    file: string,
    message: unknown,
    code: unknown,
    severity: unknown,
    line: number,
    column: number,
  ) {
    requireValid(typeof message === "string" && message.trim());
    requireValid(code == null || typeof code === "string");
    requireValid(severity === "error" || severity === "warning");
    requireValid(
      Number.isSafeInteger(line) &&
        line > 0 &&
        Number.isSafeInteger(column) &&
        column > 0,
    );
    diagnostics.push({
      server: "bun:lint",
      file,
      line,
      column,
      severity,
      message,
      code: code ?? undefined,
    });
  }
  // Bun selects the JSON dialect from the consumer's lint configuration.
  let files: number;
  if (Array.isArray(report)) {
    files = report.length;
    for (const entry of report) {
      const file = pathOf(entry.filePath);
      requireValid(!paths.has(file) && Array.isArray(entry.messages));
      paths.add(file);
      let errors = 0;
      for (const d of entry.messages) {
        requireValid(d.severity === 1 || d.severity === 2);
        if (d.severity === 2) errors++;
        add(
          file,
          d.message,
          d.ruleId,
          d.severity === 2 ? "error" : "warning",
          d.line,
          d.column,
        );
      }
      requireValid(
        errors === entry.errorCount &&
          entry.messages.length - errors === entry.warningCount,
      );
    }
  } else {
    files = report.number_of_files;
    requireValid(
      Array.isArray(report.diagnostics) &&
        Number.isSafeInteger(report.number_of_rules) &&
        report.number_of_rules > 0,
    );
    for (const d of report.diagnostics) {
      const file = pathOf(d.filename);
      paths.add(file);
      requireValid(Array.isArray(d.labels));
      const span = d.labels[0]?.span;
      add(file, d.message, d.code, d.severity, span?.line, span?.column);
    }
  }
  requireValid(Number.isSafeInteger(files) && files > 0 && files >= paths.size);
  requireValid(
    (exit === 1) === diagnostics.some((d) => d.severity === "error"),
  );
  return { diagnostics, files };
}
