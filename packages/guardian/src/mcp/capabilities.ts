import { record, RpcError, type RequestContext } from "./protocol";
export class ToolInputError extends RpcError {}

// Reject empty or whitespace-only paths and embedded NULs.
const pathPattern = /^(?![\s\S]*\0)\s*\S[\s\S]*$/u;
const tools = [
  {
    name: "get_details",
    method: "details",
    description: "Read historical details by ID.",
  },
  {
    name: "get_status",
    method: "bunTest/status",
    description: "Verify workspace or affected files. Prefer brief:true.",
  },
  {
    name: "get_coverage",
    method: "bunTest/coverage",
    description: "Read uncovered lines.",
  },
  {
    name: "force_run",
    method: "bunTest/run",
    description: "Rerun checks intentionally.",
  },
];
export function catalog(ctx: RequestContext) {
  return tools.map(({ name, description }) => ({
    name,
    description,
    ...(ctx.version === "2024-11-05" || ctx.version === "2025-03-26"
      ? {}
      : {
          annotations: {
            readOnlyHint: name === "get_details" || name === "get_coverage",
            openWorldHint: false,
          },
          outputSchema: { type: "object", additionalProperties: true },
        }),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      ...(name === "get_details"
        ? {
            required: ["id"],
            properties: { id: { type: "string", minLength: 1 } },
          }
        : {
            properties: {
              files: {
                type: "array",
                items: {
                  type: "string",
                  minLength: 1,
                  pattern: pathPattern.source,
                },
                ...(name === "get_status" ? { minItems: 1 } : {}),
              },
              ...(name === "get_status"
                ? {
                    scope: { enum: ["affected"] },
                    compact: { type: "boolean" },
                    brief: { type: "boolean" },
                    baseline: { type: "string" },
                  }
                : {}),
            },
            ...(name === "get_status"
              ? {
                  allOf: [
                    {
                      anyOf: [
                        { properties: { scope: false, files: false } },
                        { required: ["scope", "files"] },
                      ],
                    },
                    {
                      anyOf: [
                        { properties: { baseline: false } },
                        {
                          required: ["brief"],
                          properties: { brief: { const: true } },
                        },
                      ],
                    },
                  ],
                }
              : {}),
          }),
    },
  }));
}
export function toolCall(ctx: RequestContext) {
  const tool = tools.find((t) => t.name === ctx.params.name);
  if (!tool) throw new RpcError(-32602, "Unknown tool");
  const args = ctx.params.arguments === undefined ? {} : ctx.params.arguments;
  if (!record(args)) throw new RpcError(-32602, "Invalid tool arguments");
  if (tool.name === "get_details") {
    if (
      typeof args.id !== "string" ||
      !args.id ||
      Object.keys(args).length !== 1
    )
      throw new ToolInputError(-32602, "Unknown or expired detail ID");
  } else if (
    Object.keys(args).some(
      (key) =>
        key !== "files" &&
        (tool.name !== "get_status" ||
          !["compact", "brief", "scope", "baseline"].includes(key)),
    ) ||
    ("baseline" in args &&
      (typeof args.baseline !== "string" || !args.brief)) ||
    ("brief" in args && typeof args.brief !== "boolean") ||
    ("compact" in args && typeof args.compact !== "boolean") ||
    (tool.name === "get_status" &&
      ("files" in args || "scope" in args) &&
      (args.scope !== "affected" ||
        !Array.isArray(args.files) ||
        !args.files.length)) ||
    ("files" in args &&
      (!Array.isArray(args.files) ||
        args.files.some(
          (file: unknown) =>
            typeof file !== "string" || !pathPattern.test(file),
        )))
  )
    throw new ToolInputError(-32602, "Invalid tool arguments");

  return { tool, args };
}
