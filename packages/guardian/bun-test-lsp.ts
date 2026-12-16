#!/usr/bin/env bun
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { frame, Frames } from "./src/lsp/client";
import {
  Coordinator,
  type VerificationRequest,
} from "./src/verification/coordinator";
import { watchWorkspace } from "./src/workspace/watcher";
import type { Failure } from "./src/test/results";

export async function serveLsp(
  input?: AsyncIterable<Uint8Array>,
  write = (value: Uint8Array) => {
    process.stdout.write(value);
  },
  bridged = process.argv.includes("--bridged"),
  lifecycle: Pick<NodeJS.Process, "once" | "exit"> | undefined = input
    ? undefined
    : process,
) {
  const root = realpathSync(process.cwd());
  const coordinator = new Coordinator(root);
  const published = new Set<string>();
  const pending = new Map<number | string, AbortController>();
  let closing = false;

  function send(payload: object) {
    write(frame({ jsonrpc: "2.0", ...payload }));
  }

  function publish(failures: Failure[]) {
    const byUri = new Map<string, Failure[]>();
    for (const failure of failures) {
      if (!failure.file) continue;
      const uri = pathToFileURL(resolve(root, failure.file)).href;
      const entries = byUri.get(uri) ?? [];
      entries.push(failure);
      byUri.set(uri, entries);
    }
    for (const uri of new Set([...published, ...byUri.keys()])) {
      const diagnostics = (byUri.get(uri) ?? []).map(
        ({ line, message, test }) => ({
          range: {
            start: { line, character: 0 },
            end: { line, character: 120 },
          },
          severity: 1,
          source: "bun:test",
          code: test,
          message: "[" + test + "] " + message,
        }),
      );
      send({
        method: "textDocument/publishDiagnostics",
        params: { uri, diagnostics },
      });
    }
    published.clear();
    for (const uri of byUri.keys()) published.add(uri);
  }

  async function verify(request: VerificationRequest) {
    watcher.cancel();
    const result = await coordinator.verify(request);
    if (result.status !== "STALE" && !closing && !bridged)
      publish(result.failingTests);
    return result;
  }

  const watcher = watchWorkspace(
    root,
    () => {
      if (closing) return;
      if (bridged) {
        try {
          coordinator.reconcile();
        } catch (error) {
          console.error(error);
        }
      } else
        void verify({ kind: "status" }).catch((error) => console.error(error));
    },
    (file) => {
      if (!coordinator.invalidate(file)) return false;
      if (bridged)
        send({
          method: "guardian/invalidated",
          params: { file, affectedFiles: coordinator.affectedFiles(file) },
        });
      return true;
    },
  );

  const session = crypto.randomUUID();
  let last:
    { token: string; files: Map<string, string>; links: string } | undefined;
  function prepare(base?: string, fence = false) {
    watcher.cancel();
    const { generation, disk } = coordinator.prepare();
    const token = session + ":" + generation + ":" + watcher.epoch;
    const revision = { generation, fingerprint: disk.fingerprint, token };
    if (fence) return revision;
    const previous = last?.token === base ? last?.files : undefined;
    const links = JSON.stringify([...(disk.links ?? [])]);
    const reset =
      last?.links !== links ||
      !previous ||
      previous.size !== disk.files.size ||
      [...disk.files.keys()].some((id) => !previous.has(id));
    const changed = reset
      ? []
      : [...disk.files.keys()].filter(
          (id) => disk.files.get(id) !== previous?.get(id),
        );
    last = { token, files: disk.files, links };
    return { ...revision, base, changed, reset };
  }

  function close() {
    if (!closing) watcher.close();
    closing = true;
    return coordinator.close();
  }

  interface Request {
    id?: number | string;
    method: string;
    params?: {
      id?: number | string;
      files?: string[];
      scope?: "affected";
      base?: string;
      preparedGeneration?: number;
      token?: string;
    };
  }
  async function dispatch({ id, method, params }: Request) {
    if (method === "$/cancelRequest" && params?.id !== undefined) {
      pending.get(params.id)?.abort();
      return;
    }
    if (method === "exit") {
      await close();
      lifecycle?.exit(0);
      return;
    }
    if (method === "shutdown") {
      await close();
      send({ id, result: null });
      return;
    }
    if (method === "initialize") {
      send({
        id,
        result: {
          capabilities: {
            textDocumentSync: {
              openClose: true,
              change: 1,
              save: { includeText: false },
            },
          },
          serverInfo: { name: "bun-test-lsp", version: "1.0.0" },
        },
      });
      return;
    }
    if (
      method === "textDocument/didSave" ||
      method === "textDocument/didOpen" ||
      method === "workspace/didChangeWatchedFiles"
    ) {
      if (!closing) watcher.schedule();
      return;
    }
    if (id === undefined) return;
    if (
      bridged &&
      (method === "bunTest/prepare" || method === "bunTest/fence")
    ) {
      try {
        send({ id, result: prepare(params?.base, method === "bunTest/fence") });
      } catch (error) {
        send({ id, error: { code: -32603, message: String(error) } });
      }
      return;
    }
    const kind =
      method === "bunTest/status"
        ? "status"
        : method === "bunTest/run"
          ? "run"
          : method === "bunTest/coverage"
            ? "coverage"
            : undefined;
    if (!kind) {
      send({ id, error: { code: -32601, message: "Unknown method" } });
      return;
    }
    const files = params?.files;
    if (
      (params?.scope !== undefined &&
        (params.scope !== "affected" || kind !== "status" || !files?.length)) ||
      (files !== undefined &&
        (!Array.isArray(files) ||
          files.some((file) => typeof file !== "string" || !file)))
    ) {
      send({
        id,
        error: { code: -32602, message: "Expected an array of paths" },
      });
      return;
    }
    const controller = new AbortController();
    pending.set(id, controller);
    try {
      send({
        id,
        result: await verify({
          kind,
          files,
          scope: params?.scope,
          signal: controller.signal,
          ...(bridged && params?.token
            ? {
                preparedGeneration: params.preparedGeneration,
                isCurrent: () =>
                  params.token ===
                  session +
                    ":" +
                    params.preparedGeneration +
                    ":" +
                    watcher.epoch,
              }
            : {}),
        }),
      });
    } catch (error) {
      send({
        id,
        error: {
          code: controller.signal.aborted ? -32800 : -32603,
          message: String(error),
        },
      });
    } finally {
      pending.delete(id);
    }
  }

  // Provider shutdown must abort and reap the native test runner before exit.
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    lifecycle?.once(signal, () => {
      void close().finally(() => lifecycle.exit(0));
    });
  }
  const frames = new Frames();
  try {
    for await (const chunk of input ?? Bun.stdin.stream()) {
      for (const message of frames.push(chunk)) void dispatch(message);
    }
  } finally {
    await close();
  }
}

if (import.meta.main) await serveLsp();
