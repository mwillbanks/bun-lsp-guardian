#!/usr/bin/env bun
import { compilation } from "./build-profile";

export async function compilerArgs(plan: ReturnType<typeof compilation>) {
  const args = [...plan.args];
  if (plan.profile !== "bytecode") {
    // Keep the trusted provider inside the executable, not in a writable sidecar.
    const entry = import.meta.dir + "/provider-entry.ts";
    const result = await Bun.build({
      entrypoints: [entry],
      files: {
        [entry]:
          'import { serveTypes } from "./src/lsp/providers"; await serveTypes();',
      },
      target: "bun",
      minify: true,
    });
    if (!result.success || result.outputs.length !== 1)
      throw new AggregateError(result.logs, "Type provider bundle failed");
    args.splice(
      -4,
      0,
      "--define",
      "GUARDIAN_TYPE_PROVIDER=" +
        JSON.stringify(await result.outputs[0].text()),
    );
  }
  return args;
}

if (import.meta.main) {
  const plan = compilation(process.argv.slice(2));
  const child = Bun.spawn([process.execPath, ...(await compilerArgs(plan))], {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (await child.exited) process.exit(1);
  console.error("Built", plan.outfile, Bun.file(plan.outfile).size, "bytes");
}
