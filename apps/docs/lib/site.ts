import { normalizeBase, site } from "../src/pages.ts";

export const base = normalizeBase(process.env.GUARDIAN_DOCS_BASE ?? "/");
export const basePath = base === "/" ? "" : base.slice(0, -1);
export const sitePath = (path: string) => basePath + path;
export { site };
