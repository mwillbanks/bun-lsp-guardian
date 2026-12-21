import { record, type Fields } from "../../guardian/src/mcp/protocol";
import { createEffectiveInventory } from "../../guardian/src/workspace/graph";
import type { Snapshot } from "../../guardian/src/workspace/inventory";
import { Workstream } from "../../guardian/src/verification/workstream";
import type { openBroker } from "./broker";

type Client = Pick<
  Awaited<ReturnType<typeof openBroker>>,
  "status" | "assertConnected"
>;

export function acceptanceSession(
  root: string,
  client: Client,
  participants: string[],
  taskId: string,
  inspect: (root: string) => Snapshot = createEffectiveInventory(root).scan,
) {
  let baseline = inspect(root);
  let latest: Fields | undefined;
  let stream: Workstream | undefined;
  let activeCoverage: boolean | undefined;
  let report: (data: Fields) => void = () => {};
  let reused = true;
  function event(params?: Fields) {
    latest = params && record(params.data) ? params.data : undefined;
  }
  // Internal lookups compare against the observed edit set. Only the final
  // acceptance check can certify that it survived the asynchronous boundary.
  function current(fingerprint = baseline.fingerprint) {
    client.assertConnected();
    const { ownerId, generation, revision } = latest ?? {};
    if (
      typeof ownerId === "string" &&
      ownerId &&
      typeof generation === "number" &&
      Number.isSafeInteger(generation) &&
      revision === fingerprint
    )
      return { ownerId, generation, inputs: revision };
    return undefined;
  }
  function create(coverage: boolean) {
    return new Workstream(
      {
        workspace: root,
        taskId,
        participants,
        revision: taskId,
        scope: "affected",
        gates: ["typecheck", "lint", "test"],
        coverage,
      },
      {
        current,
        async run(request, signal) {
          const { files } = request;
          const digest = Bun.SHA256.hash(
            JSON.stringify(["affected", [...files].sort(), coverage]),
            "hex",
          );
          let value = latest;
          if (
            !value ||
            !current() ||
            value.scopeDigest !== digest ||
            value.scope !== "affected" ||
            value.pending !== false ||
            value.status !== "PASS" ||
            (value.transition !== "pass" && value.transition !== "resolution")
          ) {
            reused = false;
            const measured = coverage
              ? await client.status(files, true, signal)
              : undefined;
            if (measured) {
              signal.throwIfAborted();
              client.assertConnected();
              report(measured);
            }
            value = await client.status(files, false, signal);
            signal.throwIfAborted();
            client.assertConnected();
            report(value);
            if (
              value.scope !== "affected" ||
              value.verifiedGeneration !== value.generation ||
              value.scopePending ||
              (coverage &&
                (!measured ||
                  measured.status !== "PASS" ||
                  measured.scope !== "targeted" ||
                  measured.complete !== true ||
                  measured.verifiedGeneration !== value.generation ||
                  measured.generation !== value.generation ||
                  measured.ownerId !== value.ownerId ||
                  measured.revision !== value.revision ||
                  !record(measured.uncoveredLines) ||
                  Object.values(measured.uncoveredLines).some(
                    (lines) => !Array.isArray(lines) || lines.length > 0,
                  )))
            )
              throw Error("Guardian returned incomplete evidence");
            latest = value;
          }
          const ref = current();
          if (!ref) throw Error("Guardian evidence changed");
          return {
            ...request,
            ...ref,
            status:
              value.status === "PASS"
                ? ("PASS" as const)
                : value.status === "FAIL"
                  ? ("FAIL" as const)
                  : ("UNAVAILABLE" as const),
            tests: Array.isArray(value.executedFiles)
              ? value.executedFiles.filter(
                  (f): f is string => typeof f === "string",
                )
              : [],
            ...(typeof value.id === "string" ? { detailId: value.id } : {}),
          };
        },
      },
    );
  }
  return {
    event,
    hasChanges: () => baseline.fingerprint !== inspect(root).fingerprint,
    async boundary(
      role: string,
      coverage: boolean,
      signal: AbortSignal,
      observe: (value: Fields) => void,
    ) {
      signal.throwIfAborted();
      client.assertConnected();
      if (activeCoverage !== undefined && activeCoverage !== coverage)
        throw Error("Guardian requirements changed");
      activeCoverage = coverage;
      stream ??= create(coverage);
      const next = inspect(root);
      for (const path of new Set([
        ...baseline.files.keys(),
        ...next.files.keys(),
      ])) {
        if (baseline.files.get(path) !== next.files.get(path))
          stream.observe({ role, path });
      }
      baseline = next;
      reused = true;
      report = observe;
      const reason =
        role === "signoff" ? ("finalize" as const) : ("handoff" as const);
      const result =
        reason === "finalize"
          ? await stream.finalize({ revision: taskId }, signal)
          : await stream.checkpoint(reason, "affected", signal);
      signal.throwIfAborted();
      client.assertConnected();
      const accepted = current(inspect(root).fingerprint);
      const success =
        latest?.status === "PASS" &&
        result.state === "current" &&
        result.evidence?.status === "PASS" &&
        result.evidence.inputs === next.fingerprint &&
        accepted?.inputs === next.fingerprint &&
        accepted.ownerId === result.evidence.ownerId &&
        accepted.generation === result.evidence.generation;
      return { reason, reused, success };
    },
  };
}
