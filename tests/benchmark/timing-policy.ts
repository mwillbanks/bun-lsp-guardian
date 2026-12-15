import * as ts from "typescript/unstable/ast";
import { API } from "typescript/unstable/async";
import { existsSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";

export async function violations(
  files: string[],
  virtual?: Record<string, string>,
) {
  const paths = virtual
    ? Object.keys(virtual)
    : [...new Bun.Glob("tests/**/*.ts").scanSync(".")];
  const sources = new Map<string, ts.SourceFile>();
  const inputs = new Map(
    Object.entries(virtual ?? {}).map(([path, code]) => [resolve(path), code]),
  );
  const api = new API({
    cwd: process.cwd(),
    fs: virtual
      ? {
          readFile: (p) => inputs.get(p),
          fileExists: (p) => inputs.has(p) || undefined,
        }
      : undefined,
  });
  try {
    const snapshot = await api.updateSnapshot({
      openFiles: paths.map((p) => resolve(p)),
    });
    try {
      for (const path of paths) {
        const project = await snapshot.getDefaultProjectForFile(resolve(path));
        const source = await project?.program.getSourceFile(resolve(path));
        if (!source) throw Error("Missing timing input: " + path);
        sources.set(normalize(path), source);
      }
      return inspect(files, sources, virtual);
    } finally {
      await snapshot.dispose();
    }
  } finally {
    await api.close();
  }
}
function inspect(
  files: string[],
  sources: Map<string, ts.SourceFile>,
  virtual?: Record<string, string>,
) {
  const errors: string[] = [];
  const exports = new Map<string, Map<string, string>>();
  function scan(path: string) {
    path = normalize(path);
    const known = exports.get(path);
    if (known) return known;
    const names = new Map<string, string>();
    exports.set(path, names);
    const file = sources.get(path)!;
    function builtin(spec: string) {
      const id = spec.replace(/^node:/, "");
      if (id === "timers" || id === "timers/promises") return "timers";
      if (id === "bun") return "Bun";
      if (id === "perf_hooks" || id === "process") return id;
    }
    function identity(node: ts.Node): string {
      if (ts.isAwaitExpression(node)) return identity(node.expression);
      if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          node.expression.getText() === "require") &&
        node.arguments[0] &&
        ts.isStringLiteral(node.arguments[0])
      )
        return builtin(node.arguments[0].text) ?? "";
      if (ts.isIdentifier(node)) return names.get(node.text) ?? node.text;
      if (ts.isPropertyAccessExpression(node))
        return identity(node.expression) + "." + node.name.text;
      if (
        ts.isElementAccessExpression(node) &&
        ts.isStringLiteral(node.argumentExpression)
      )
        return identity(node.expression) + "." + node.argumentExpression.text;
      if (ts.isParenthesizedExpression(node)) return identity(node.expression);
      return "";
    }
    function report(node: ts.Node, name: string) {
      errors.push(
        path +
          ":" +
          (file.getLineAndCharacterOfPosition(node.getStart()).line + 1) +
          " " +
          name,
      );
    }
    function visit(node: ts.Node) {
      if (
        ts.isImportDeclaration(node) &&
        node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
      )
        return;
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        const spec = node.moduleSpecifier.text;
        const bindings = ts.isImportDeclaration(node)
          ? node.importClause?.namedBindings
          : node.exportClause;
        let imported: Map<string, string> | undefined;
        if (spec.startsWith(".")) {
          const base = join(dirname(path), spec);
          if (/(^|\/)(e2e\/|integration\/mcp-client)/.test(base))
            report(node, "real process fixture");
          const resolved = [
            base + ".ts",
            base + ".tsx",
            base + "/index.ts",
            base,
          ].find((p) =>
            virtual ? p in virtual : existsSync(p) && /\.tsx?$/.test(p),
          );
          if (resolved && (virtual || resolved.startsWith("tests/")))
            imported = scan(resolved);
        }
        if (
          bindings &&
          (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))
        ) {
          for (const b of bindings.elements) {
            const original = (b.propertyName ?? b.name).text;
            const namespace = builtin(spec);
            names.set(
              b.name.text,
              imported?.get(original) ??
                (namespace ? namespace + "." + original : original),
            );
          }
        }
        const namespace = builtin(spec);
        if (namespace && bindings && ts.isNamespaceImport(bindings))
          names.set(bindings.name.text, namespace);
        if (
          namespace &&
          ts.isImportDeclaration(node) &&
          node.importClause?.name
        )
          names.set(node.importClause.name.text, namespace);
      }
      if (ts.isVariableDeclaration(node) && node.initializer) {
        const from = identity(node.initializer);
        if (ts.isIdentifier(node.name))
          names.set(node.name.text, from || "local");
        if (ts.isObjectBindingPattern(node.name))
          for (const b of node.name.elements)
            if (b.name)
              names.set(
                b.name.getText(),
                from + "." + (b.propertyName ?? b.name).getText(),
              );
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const name = identity(node.expression).replace(
          /^(globalThis|global|perf_hooks)\./,
          "",
        );
        if (
          /^(?:(?:timers\.)?(?:setTimeout|setInterval|setImmediate)|Date\.now|performance\.now|Bun\.(?:sleep|sleepSync|nanoseconds)|process\.hrtime(?:\.bigint)?)$/.test(
            name,
          ) ||
          (name === "Date" &&
            (!ts.isNewExpression(node) || !node.arguments?.length))
        )
          report(node, name);
      }
      node.forEachChild(visit);
    }
    visit(file);
    return names;
  }
  for (const path of files) scan(path);
  return errors;
}
