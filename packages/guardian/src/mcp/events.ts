// MCP Events beta, modelcontextprotocol/ext-events@537c03d0815f422ce2b347651185164d53abbd32.
import { filterInterest } from "../verification/interests";
import { record, RpcError, type Fields } from "./protocol";

export const eventsExtension = "io.modelcontextprotocol/events";
const transitions = [
  "pass",
  "failure",
  "resolution",
  "unavailable",
  "invalidated",
  "stale",
  "gap",
];
const strings = {
  type: "array",
  maxItems: 64,
  items: { type: "string", minLength: 1, maxLength: 512 },
};
const properties = {
  include: strings,
  exclude: strings,
  providers: strings,
  autoVerify: { type: "boolean" },
  coverage: { type: "boolean" },
  dependencies: { type: "boolean" },
  transitions: { ...strings, items: { enum: transitions } },
};
const token = { type: "string", maxLength: 256 };
const payload = {
  transition: { enum: transitions },
  status: token,
  ownerId: token,
  sequence: { type: "integer" },
  generation: { type: "integer" },
  scope: { enum: ["affected", "workspace"] },
  selected: { type: "integer", minimum: 0 },
  id: token,
  revision: token,
  scopeDigest: token,
  paths: strings,
  workspaceStatus: token,
  pending: { type: "boolean" },
};
export const eventType = {
  name: "guardian.evidence.changed",
  description:
    "Material verification changes. Use id with get_details. On truncation read the authoritative snapshot.",
  delivery: ["push"],
  inputSchema: {
    $id: "urn:guardian:evidence:input:v1",
    type: "object",
    properties,
    additionalProperties: false,
  },
  payloadSchema: {
    $id: "urn:guardian:evidence:payload:v1",
    type: "object",
    properties: payload,
    required: ["transition", "status", "ownerId", "sequence"],
    additionalProperties: false,
  },
};
function invalid(): never {
  throw new RpcError(-32602, "Invalid event subscription");
}
function list(value: unknown): string[] | undefined {
  if (value === undefined) return;
  if (
    !Array.isArray(value) ||
    value.length > 64 ||
    !value.every(
      (v) => typeof v === "string" && v.length > 0 && v.length <= 512,
    )
  )
    invalid();
  return value;
}
export function subscription(params: Fields) {
  if (typeof params.name !== "string") invalid();
  if (params.name !== eventType.name)
    throw new RpcError(-32023, "Unknown event", { kind: "event" });
  const args = params.arguments === undefined ? {} : params.arguments;
  if (
    !record(args) ||
    Object.keys(args).some((k) => !Object.hasOwn(properties, k))
  )
    invalid();
  const { dependencies, autoVerify, coverage } = args;
  if (coverage !== undefined && typeof coverage !== "boolean") invalid();
  if (autoVerify !== undefined && typeof autoVerify !== "boolean") invalid();
  const { cursor = null, maxAgeMs, heartbeatMs = 30000 } = params;
  if (cursor !== null && typeof cursor !== "string") invalid();
  if (
    typeof heartbeatMs !== "number" ||
    !Number.isSafeInteger(heartbeatMs) ||
    heartbeatMs < 1
  )
    invalid();
  if (
    maxAgeMs !== undefined &&
    (typeof maxAgeMs !== "number" ||
      !Number.isSafeInteger(maxAgeMs) ||
      maxAgeMs < 0)
  )
    invalid();
  if (dependencies !== undefined && typeof dependencies !== "boolean")
    invalid();
  const filter = {
    patterns: list(args.include),
    exclusions: list(args.exclude),
    providers: list(args.providers),
    transitions: list(args.transitions),
    dependencies,
    coverage,
  };
  if (filter.transitions?.some((v) => !transitions.includes(v))) invalid();
  let matched: string[] | undefined;
  try {
    const apply = filterInterest(filter, (_, paths) => {
      matched = paths;
    });
    return {
      auto: autoVerify ? filter : undefined,
      cursor,
      maxAgeMs,
      heartbeatMs: Math.min(60000, Math.max(1000, heartbeatMs)),
      matches(result: Fields, files: string[]): string[] | undefined {
        matched = undefined;
        apply(result, files);
        return matched;
      },
    };
  } catch {
    return invalid();
  }
}

const pathLimit = 512;

type Entry = {
  cursor: string;
  timestamp: string;
  eventId: string;
  data: Fields;
  files: string[];
  providers: Fields;
  affectedFiles: string[];
  coverage: boolean;
};
function identifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 256 &&
    /^[\w.:/-]+$/.test(value)
  );
}
export class Journal {
  private history: Entry[] = [];
  private owner?: string;
  private sequence = 0;
  private retired = new Set<string>();
  private initial: string = crypto.randomUUID();
  constructor(private now: () => number) {}
  get cursor() {
    return this.history.at(-1)?.cursor ?? this.initial;
  }
  append(result: Fields, files: string[]) {
    const { ownerId, sequence, status, transition } = result;
    if (
      !identifier(ownerId) ||
      !identifier(status) ||
      typeof transition !== "string" ||
      !transitions.includes(transition) ||
      typeof sequence !== "number" ||
      !Number.isSafeInteger(sequence) ||
      sequence < 1
    )
      return;
    if (
      this.retired.has(ownerId) ||
      (ownerId === this.owner && sequence <= this.sequence)
    )
      return;
    const rotated = this.owner !== undefined && this.owner !== ownerId;
    const gap =
      rotated ||
      transition === "gap" ||
      files.length > pathLimit ||
      (Array.isArray(result.affectedFiles) &&
        result.affectedFiles.length > pathLimit) ||
      (this.owner === ownerId && sequence !== this.sequence + 1);
    if (rotated && this.owner) {
      this.retired.add(this.owner);
      if (this.retired.size > 64)
        this.retired.delete(this.retired.values().next().value!);
    }
    if (gap) {
      this.history = [];
      this.initial = crypto.randomUUID();
    }
    this.owner = ownerId;
    this.sequence = sequence;
    const data: Fields = { ownerId, sequence, status, transition };

    for (const key of ["id", "scopeDigest", "revision", "workspaceStatus"])
      if (identifier(result[key])) data[key] = result[key];
    if (result.scope === "affected" || result.scope === "workspace")
      data.scope = result.scope;
    if (
      typeof result.selected === "number" &&
      Number.isSafeInteger(result.selected) &&
      result.selected >= 0
    )
      data.selected = result.selected;
    if (Number.isSafeInteger(result.generation))
      data.generation = result.generation;
    if (typeof result.pending === "boolean") data.pending = result.pending;
    else if (typeof result.pending === "number")
      data.pending = status === "PENDING";
    const providers = Object.fromEntries(
      Object.keys(result.providers ?? {})
        .slice(0, 64)
        .map((k) => [k, true]),
    );
    const affectedFiles = Array.isArray(result.affectedFiles)
      ? result.affectedFiles.slice(0, pathLimit)
      : [];
    const entry: Entry = {
      data,
      files: files.slice(0, pathLimit),
      providers,
      affectedFiles,
      coverage: Boolean(result.coverage),
      eventId: Bun.SHA256.hash(JSON.stringify([ownerId, sequence]), "hex"),
      cursor: crypto.randomUUID(),
      timestamp: new Date(this.now()).toISOString(),
    };
    if (this.history.length >= 128) this.initial = this.history.shift()!.cursor;
    this.history.push(entry);
    return { entry, gap, initial: this.initial };
  }
  resume({ cursor, maxAgeMs }: ReturnType<typeof subscription>) {
    if (cursor === null)
      return { cursor: this.cursor, truncated: false, entries: [] };
    const index =
      cursor === this.initial
        ? 0
        : this.history.findIndex((e) => e.cursor === cursor) + 1;
    let truncated = index === 0 && cursor !== this.initial;
    const since = maxAgeMs === undefined ? -Infinity : this.now() - maxAgeMs;
    let start = index;
    while (
      start < this.history.length &&
      Date.parse(this.history[start]!.timestamp) < since
    ) {
      start++;
      truncated = true;
    }
    return {
      cursor: this.history[start - 1]?.cursor ?? this.initial,
      truncated,
      entries: this.history.slice(start),
    };
  }
}
export function occurrence(
  entry: Entry,
  filter: ReturnType<typeof subscription>,
) {
  const { data, eventId, cursor, timestamp, files, affectedFiles, providers } =
    entry;
  const matched = filter.matches(
    { ...data, affectedFiles, providers, coverage: entry.coverage },
    files,
  );
  if (!matched) return;
  const paths = matched.filter(
    (path) =>
      path.length <= 120 &&
      /^[\w.-]+(?:\/[\w.-]+)*$/.test(path) &&
      !path.split("/").some((part) => part === "." || part === ".."),
  );
  return {
    name: eventType.name,
    data: paths.length && paths.length <= 5 ? { ...data, paths } : data,
    eventId,
    cursor,
    timestamp,
  };
}
