export type Fields = Record<string, unknown>;
export const modernVersion = "2026-07-28";
export const supportedVersions = [
  modernVersion,
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
export const serverInfo = { name: "mcp-lsp-bridge", version: "1.0.0" };
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: Fields,
  ) {
    super(message);
  }
}
export function record(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function requestId(value: unknown): value is string | number {
  return typeof value === "string" || Number.isSafeInteger(value);
}
function fields(value: unknown): Fields {
  if (!record(value)) throw new RpcError(-32602, "Invalid request parameters");
  return value;
}
export interface Connection {
  version?: string;
  capabilities?: Fields;
  clientInfo?: Fields;
  extensions?: Fields;
}
export function decodeRequest(
  frame: Fields,
  connection: Connection,
  signal: AbortSignal,
) {
  const { id, method } = frame;
  if (!requestId(id) || typeof method !== "string")
    throw new RpcError(-32600, "Invalid request");
  const params = frame.params === undefined ? {} : fields(frame.params);
  const meta = params._meta === undefined ? {} : fields(params._meta);
  const prefix = "io.modelcontextprotocol/";
  const declared = meta[prefix + "protocolVersion"];
  const init = method === "initialize";
  const modern = declared !== undefined;
  const version = modern
    ? declared
    : init
      ? params.protocolVersion === undefined
        ? "2024-11-05"
        : params.protocolVersion
      : (connection.version ?? "2024-11-05");
  if (
    typeof version !== "string" ||
    (!modern &&
      (method === "server/discover" ||
        prefix + "clientCapabilities" in meta ||
        prefix + "clientInfo" in meta))
  )
    throw new RpcError(-32602, "Invalid protocol metadata");
  if (
    modern
      ? version !== modernVersion
      : !supportedVersions.slice(1).includes(version)
  )
    throw new RpcError(-32022, "Unsupported protocol version", {
      requested: version,
      supported: supportedVersions,
    });
  const clientCapabilities = modern
    ? fields(meta[prefix + "clientCapabilities"])
    : init
      ? fields(params.capabilities === undefined ? {} : params.capabilities)
      : (connection.capabilities ?? {});
  const info = modern
    ? meta[prefix + "clientInfo"]
    : init
      ? params.clientInfo
      : connection.clientInfo;
  const clientInfo = info === undefined ? undefined : fields(info);
  if (
    clientInfo &&
    (typeof clientInfo.name !== "string" ||
      typeof clientInfo.version !== "string")
  )
    throw new RpcError(-32602, "Invalid client identity");
  const offered =
    clientCapabilities.extensions === undefined
      ? {}
      : fields(clientCapabilities.extensions);
  if (!Object.values(offered).every(record))
    throw new RpcError(-32602, "Invalid extension settings");
  const extensions = Object.fromEntries(
    Object.entries(offered).filter(
      ([key]) => modern && Object.hasOwn(connection.extensions ?? {}, key),
    ),
  );
  return {
    id,
    method,
    params,
    signal,
    version,
    modern,
    clientCapabilities,
    clientInfo,
    extensions,
  };
}
export type RequestContext = ReturnType<typeof decodeRequest>;
export function encodeResult(ctx: RequestContext, value: Fields) {
  const result = ctx.modern
    ? {
        resultType: "complete",
        ...value,
        _meta: {
          ...(record(value._meta) ? value._meta : {}),
          "io.modelcontextprotocol/serverInfo": serverInfo,
        },
      }
    : value;
  return { jsonrpc: "2.0", id: ctx.id, result };
}
