import * as ts from "typescript/ast";
import { API } from "typescript/async";
import { createFileSystemWithLib } from "typescript/fs";
import { dirname, join, normalize, resolve } from "node:path";

const suite = /(?:^|[./_-])(?:test|spec)\.[cm]?[jt]sx?$/;
const processLane = /(?:^|\/)(?:e2e|integration)\//;

// Include unnamed helpers. Only suites are roots; runtime modules are not tests.
function candidate(path: string) {
  return (
    !/(^|\/)(node_modules|dist|build|scripts|coverage)\//.test(path) &&
    !processLane.test(path)
  );
}

function unitFiles() {
  return [
    ...new Bun.Glob(
      "{tests,apps,packages}/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs}",
    ).scanSync("."),
  ]
    .map((path) => path.replaceAll("\\", "/"))
    .filter(candidate);
}

function unitSuites(paths: string[]) {
  return paths.filter((path) => suite.test(path));
}

export async function violations(
  files?: string[],
  virtual?: Record<string, string>,
) {
  const paths = virtual ? Object.keys(virtual).filter(candidate) : unitFiles();
  const sources = new Map<string, ts.SourceFile>();
  const api = new API({ cwd: process.cwd() });
  try {
    const snapshot = await api.createSnapshot({
      fileSystem: virtual
        ? createFileSystemWithLib(
            Object.entries(virtual).map(([path, code]) => [
              resolve(path),
              code,
            ]),
          )
        : undefined,
      openFiles: paths.map((p) => resolve(p)),
    });
    try {
      for (const path of paths) {
        const project = await snapshot.getDefaultProjectForFile(resolve(path));
        const source = await project?.program.getSourceFile(resolve(path));
        if (!source) throw Error("Missing timing input: " + path);
        sources.set(normalize(path), source);
      }
      return inspect(files ?? unitSuites(paths), sources);
    } finally {
      await snapshot.dispose();
    }
  } finally {
    await api.close();
  }
}
function resolveModule(base: string, sources: Map<string, ts.SourceFile>) {
  const target = base.replace(/\.([cm]?)js(x?)$/, ".$1ts$2");
  for (const ext of [
    "",
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".mts",
    ".cts",
    ".mjs",
    ".cjs",
  ]) {
    for (const candidate of [target + ext, base + ext, base + "/index" + ext]) {
      const key = normalize(candidate);
      if (sources.has(key)) return key;
    }
  }
}

// Follow runtime entrypoints so colocated test-only modules stay in scope.
function excludeRuntime(sources: Map<string, ts.SourceFile>) {
  function exclude(path: string) {
    const file = sources.get(path);
    if (!file || suite.test(path)) return;
    sources.delete(path);
    function visit(node: ts.Node) {
      const spec =
        ts.isImportDeclaration(node) || ts.isExportDeclaration(node)
          ? node.moduleSpecifier
          : ts.isCallExpression(node) &&
              node.expression.kind === ts.SyntaxKind.ImportKeyword
            ? node.arguments[0]
            : undefined;
      if (
        spec &&
        (ts.isStringLiteral(spec) ||
          ts.isNoSubstitutionTemplateLiteral(spec)) &&
        spec.text.startsWith(".")
      ) {
        const target = resolveModule(join(dirname(path), spec.text), sources);
        if (target) exclude(target);
      }
      node.forEachChild(visit);
    }
    visit(file);
  }
  for (const entry of [
    "packages/benchmarks/run.ts",
    "packages/benchmarks/measure.ts",
    "packages/guardian/mcp-lsp-bridge.ts",
    "packages/guardian/bun-test-lsp.ts",
    "packages/opencode-guardian/src/index.ts",
    "packages/opencode-guardian/src/accept.ts",
    "packages/opencode-guardian/src/broker.ts",
    "packages/opencode-guardian/src/session.ts",
  ])
    exclude(normalize(entry));
}

function inspect(files: string[], sources: Map<string, ts.SourceFile>) {
  excludeRuntime(sources);
  const errors: string[] = [];
  type ExportValue = string | ((seen: Set<string>) => string | undefined);
  const modules = new Map<string, Map<string, ExportValue>>();
  // Keep export links live: a cycle can encounter a partially visited module.
  const stars = new Map<string, string[]>();
  function lookup(
    path: string,
    key: string,
    seen = new Set<string>(),
  ): string | undefined {
    const binding = path + "\0" + key;
    if (seen.has(binding)) return;
    seen.add(binding);
    const direct = modules.get(path)?.get(key);
    if (typeof direct === "function") return direct(seen);
    if (direct !== undefined || key === "default") return direct;
    for (const source of stars.get(path) ?? []) {
      const value = modules.has(source)
        ? lookup(source, key, seen)
        : source + "." + key;
      if (value !== undefined) return value;
    }
  }
  function scan(path: string) {
    path = normalize(path);
    const known = modules.get(path);
    if (known) return known;
    const exported = new Map<string, ExportValue>();
    modules.set(path, exported);
    const forwarded: string[] = [];
    stars.set(path, forwarded);
    const file = sources.get(path)!;
    let names = new Map<string, string>();
    function report(node: ts.Node, name: string) {
      errors.push(
        path +
          ":" +
          (file.getLineAndCharacterOfPosition(node.getStart()).line + 1) +
          " " +
          name,
      );
    }
    function origin(node: ts.Node, spec: string): string {
      const id = spec.replace(/^node:/, "");
      if (id === "timers" || id === "timers/promises") return "timers";
      if (id === "bun") return "Bun";
      if (id === "perf_hooks" || id === "process") return id;
      if (!spec.startsWith(".")) return "local";
      const base = join(dirname(path), spec).replaceAll("\\", "/");
      if (processLane.test(base)) {
        report(node, "real process fixture");
        return "local";
      }
      const key = resolveModule(base, sources);
      if (key) {
        scan(key);
        return key;
      }
      return "local";
    }
    function member(from: string, property: string): string {
      if (modules.has(from)) return lookup(from, property) ?? "local";
      if (property === "default") return from;
      return from + "." + property;
    }
    const loaderOrigins = new Map<ts.CallExpression, string>();
    function loaderOrigin(node: ts.CallExpression): string | undefined {
      const cached = loaderOrigins.get(node);
      if (cached !== undefined) return cached;
      const spec = node.arguments[0];
      if (
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) &&
            node.expression.text === "require" &&
            !names.has("require"))) &&
        spec &&
        (ts.isStringLiteral(spec) || ts.isNoSubstitutionTemplateLiteral(spec))
      ) {
        const from = origin(node, spec.text);
        loaderOrigins.set(node, from);
        return from;
      }
    }
    function identity(node: ts.Node): string {
      if (
        ts.isAwaitExpression(node) ||
        ts.isParenthesizedExpression(node) ||
        ts.isAsExpression(node) ||
        ts.isNonNullExpression(node)
      )
        return identity(node.expression);
      if (ts.isCallExpression(node)) {
        const from = loaderOrigin(node);
        if (from !== undefined) return from;
        const callee = identity(node.expression);
        if (callee.endsWith(".bind")) return callee.slice(0, -5);
      }
      if (ts.isIdentifier(node)) return names.get(node.text) ?? node.text;
      if (ts.isPropertyAccessExpression(node))
        return member(identity(node.expression), node.name.text);
      if (
        ts.isElementAccessExpression(node) &&
        ts.isStringLiteral(node.argumentExpression)
      )
        return member(identity(node.expression), node.argumentExpression.text);
      return "local";
    }
    function bind(name: ts.BindingName, value: string) {
      if (ts.isIdentifier(name)) names.set(name.text, value);
      else
        for (const element of name.elements) {
          if (!ts.isBindingElement(element) || !element.name) continue;
          const key = element.propertyName ?? element.name;
          bind(
            element.name,
            ts.isIdentifier(key) || ts.isStringLiteral(key)
              ? member(value, key.text)
              : "local",
          );
        }
    }
    function assign(target: ts.Expression, value: string) {
      if (ts.isIdentifier(target)) names.set(target.text, value);
      else if (ts.isObjectLiteralExpression(target)) {
        for (const item of target.properties) {
          if (
            ts.isShorthandPropertyAssignment(item) &&
            ts.isIdentifier(item.name)
          )
            assign(item.name, member(value, item.name.text));
          else if (
            ts.isPropertyAssignment(item) &&
            (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name))
          )
            assign(item.initializer, member(value, item.name.text));
        }
      }
    }
    function exportBinding(name: ts.BindingName) {
      if (ts.isIdentifier(name)) {
        exported.set(name.text, names.get(name.text) ?? "local");
      } else {
        for (const item of name.elements)
          if (ts.isBindingElement(item) && item.name) exportBinding(item.name);
      }
    }
    function visit(node: ts.Node) {
      const outer = names;
      if (
        ts.isBlock(node) ||
        ts.isFunctionLike(node) ||
        ts.isCatchClause(node) ||
        ts.isForStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isForInStatement(node)
      )
        names = new Map(outer);
      if (ts.isSourceFile(node) || ts.isBlock(node)) {
        for (const stmt of node.statements) {
          if (
            (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) &&
            stmt.name
          )
            names.set(stmt.name.text, "local");
          if (ts.isVariableStatement(stmt))
            for (const decl of stmt.declarationList.declarations)
              bind(decl.name, "local");
        }
      }
      if (ts.isFunctionExpression(node) && node.name)
        names.set(node.name.text, "local");
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        if (
          ts.isImportDeclaration(node)
            ? node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
            : ts.isTypeOnlyExportDeclaration(node)
        )
          return;
        const spec = node.moduleSpecifier;
        const from =
          spec && ts.isStringLiteral(spec)
            ? origin(node, spec.text)
            : undefined;
        const bindings = ts.isImportDeclaration(node)
          ? node.importClause?.namedBindings
          : node.exportClause;
        if (ts.isImportDeclaration(node) && node.importClause?.name && from)
          names.set(node.importClause.name.text, member(from, "default"));
        if (
          bindings &&
          (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))
        ) {
          for (const b of bindings.elements) {
            if (ts.isTypeOnlyImportOrExportDeclaration(b)) continue;
            const key = (b.propertyName ?? b.name).text;
            if (ts.isImportDeclaration(node)) {
              names.set(b.name.text, from ? member(from, key) : "local");
            } else if (!from) {
              const scope = names;
              exported.set(b.name.text, () => scope.get(key) ?? key);
            } else if (modules.has(from)) {
              exported.set(b.name.text, (seen) => lookup(from, key, seen));
            } else {
              exported.set(b.name.text, member(from, key));
            }
          }
        } else if (bindings && from) {
          (ts.isImportDeclaration(node) ? names : exported).set(
            bindings.name.text,
            from,
          );
        } else if (ts.isExportDeclaration(node) && from) {
          if (from !== "local") forwarded.push(from);
        }
        return;
      }
      if (ts.isExportAssignment(node))
        exported.set("default", identity(node.expression));
      if (ts.isParameterDeclaration(node)) bind(node.name, "local");
      if (ts.isVariableDeclaration(node))
        bind(
          node.name,
          node.initializer ? identity(node.initializer) : "local",
        );
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      )
        assign(node.left, identity(node.right));
      if (ts.isCallExpression(node)) loaderOrigin(node);
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const name = identity(node.expression)
          .replace(/\.(call|apply)$/, "")
          .replace(/^(globalThis|global|perf_hooks)\./, "");
        if (
          /^(?:(?:timers\.(?:promises\.)?)?(?:setTimeout|setInterval|setImmediate)|timers\.(?:promises\.)?scheduler\.wait|Date\.now|performance\.now|Bun\.(?:sleep|sleepSync|nanoseconds)|process\.hrtime(?:\.bigint)?)$/.test(
            name,
          ) ||
          (name === "Date" &&
            (!ts.isNewExpression(node) || !node.arguments?.length))
        )
          report(node, name);
      }
      if (ts.isSourceFile(node)) {
        for (const stmt of node.statements)
          if (ts.isImportDeclaration(stmt)) visit(stmt);
        for (const stmt of node.statements)
          if (!ts.isImportDeclaration(stmt)) visit(stmt);
      } else node.forEachChild(visit);
      if (
        ts.isVariableStatement(node) &&
        node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
      ) {
        for (const decl of node.declarationList.declarations)
          exportBinding(decl.name);
      }
      names = outer;
    }
    visit(file);
    return exported;
  }
  for (const path of files) scan(path);
  return errors;
}
