#!/usr/bin/env bun
export {};

const outDirIdx = process.argv.indexOf("--outdir");
const OUT_DIR =
  outDirIdx !== -1 && process.argv[outDirIdx + 1]
    ? process.argv[outDirIdx + 1]
    : "./bin";

const targetIdx = process.argv.indexOf("--target");
const TARGET =
  targetIdx !== -1 && process.argv[targetIdx + 1]
    ? process.argv[targetIdx + 1]
    : undefined;

const outfile = `${OUT_DIR}/mcp-lsp-bridge`;
const t0 = Bun.nanoseconds();

const result = await Bun.build({
  entrypoints: [`${import.meta.dir}/mcp-lsp-bridge.ts`],
  minify: true,
  define: { GUARDIAN_COMPILED: "true" },
  sourcemap: "inline",
  compile: {
    outfile,
    ...(TARGET ? { target: TARGET as any } : {}),
  },
});

if (!result.success) {
  console.error(`Failed to compile Guardian:`);
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

const stat = Bun.file(outfile);
const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);
console.log(`Built ${outfile} (${sizeMb} MB)`);

const elapsedMs = ((Bun.nanoseconds() - t0) / 1_000_000).toFixed(0);
console.log(`Done in ${elapsedMs}ms.`);
