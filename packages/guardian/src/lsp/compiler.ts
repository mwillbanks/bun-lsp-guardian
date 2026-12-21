import { join } from "node:path";
import type { API, Snapshot } from "typescript/async";

// TypeScript 7.0 owns incremental state on the client, not on the snapshot.
interface LegacyAPI {
  updateSnapshot(options: {
    openProjects: string[];
    fileChanges?: { changed: string[] };
  }): Promise<Pick<Snapshot, "getProjects" | "dispose">>;
  close(): Promise<void>;
}

export async function openCompiler(root: string, signal: AbortSignal) {
  // Always pair the consumer's API with its matching native executable.
  const tools = process.env.GUARDIAN_TOOL_ROOT || root;
  const manifest = await Bun.file(
    join(tools, "node_modules/typescript/package.json"),
  ).json();
  const entry = manifest.exports?.["./async"]
    ? "typescript/async"
    : "typescript/unstable/async";
  const { API: Client } = await import(Bun.resolveSync(entry, tools));
  signal.throwIfAborted();
  const api: API | LegacyAPI = new Client({ cwd: root });
  let base: Snapshot | undefined;
  return {
    async update(openProjects: string[], changed: string[] | undefined) {
      const changes = changed ? { changed } : undefined;
      if (!("createSnapshot" in api)) {
        const current = await api.updateSnapshot({
          openProjects,
          fileChanges: changes,
        });
        return { current, retained: false };
      }
      const previous = base;
      base = previous
        ? await previous.update({ openProjects, fileNotifications: changes })
        : await api.createSnapshot({ openProjects });
      await previous?.dispose();
      return { current: base, retained: true };
    },
    // API.close disposes the last retained snapshot before closing the client.
    close: () => api.close(),
  };
}
