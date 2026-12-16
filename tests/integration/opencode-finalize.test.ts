import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { acceptanceSession } from "../../packages/opencode-guardian/src/session";
import { snapshot } from "../../packages/guardian/src/workspace/inventory";

test("external acceptance checks the changed union, reuses handoff and rejects stale or failed signoff", async () => {
  const root = mkdtempSync(join(tmpdir(), "guardian-finalize-"));
  try {
    const calls: string[][] = [];
    let fail = false;
    const session = acceptanceSession(
      root,
      {
        assertConnected() {},
        async status(files) {
          calls.push(files);
          return {
            scope: "affected",
            status: fail ? "FAIL" : "PASS",
            ownerId: "owner",
            generation: calls.length,
            verifiedGeneration: calls.length,
            revision: snapshot(root).fingerprint,
            workspaceStatus: "PENDING",
            pending: 1999,
            scopePending: false,
          };
        },
      },
      ["editor", "signoff"],
      "fixture",
    );
    const check = (role: string) =>
      session.boundary(role, false, new AbortController().signal, () => {});
    expect((await check("signoff")).success).toBe(false);
    writeFileSync(join(root, "a.ts"), "export const a = 1;");
    expect((await check("editor")).success).toBe(true);
    expect((await check("signoff")).reused).toBe(true);
    expect(calls).toEqual([["a.ts"]]);
    writeFileSync(join(root, "b.ts"), "export const b = 1;");
    fail = true;
    expect((await check("signoff")).success).toBe(false);
    expect(calls[1]).toEqual(["a.ts", "b.ts"]);
    const signal = AbortSignal.abort();
    await expect(
      session.boundary("signoff", false, signal, () => {}),
    ).rejects.toBeDefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("host fences stale revisions, reuses exact events and rejects incomplete coverage", async () => {
  const root = mkdtempSync(join(tmpdir(), "guardian-event-"));
  try {
    let calls = 0;
    const session = acceptanceSession(
      root,
      {
        assertConnected() {},
        async status() {
          calls++;
          return {
            status: "PASS",
            scope: "affected",
            revision: "stale",
            ownerId: "one",
            generation: 2,
            verifiedGeneration: 2,
          };
        },
      },
      ["signoff"],
      "fixture",
    );
    const check = () =>
      session.boundary(
        "signoff",
        false,
        new AbortController().signal,
        () => {},
      );
    writeFileSync(join(root, "a.ts"), "export const a = 1;");
    const data = {
      status: "PASS",
      scope: "affected",
      transition: "pass",
      ownerId: "one",
      revision: snapshot(root).fingerprint,
      generation: 1,
      pending: false,
      scopeDigest: Bun.SHA256.hash(
        JSON.stringify(["affected", ["a.ts"], false]),
        "hex",
      ),
    };
    session.event({ data });
    expect(await check()).toMatchObject({ reused: true, success: true });
    expect(calls).toBe(0);
    session.event();
    expect((await check()).success).toBe(false);
    expect(calls).toBe(1);
    const coverage = acceptanceSession(
      root,
      {
        assertConnected() {},
        async status(_files, measure) {
          return {
            ...data,
            scope: measure ? "targeted" : "affected",
            revision: snapshot(root).fingerprint,
            verifiedGeneration: 1,
            complete: true,
            uncoveredLines: { "a.ts": [1] },
          };
        },
      },
      ["signoff"],
      "coverage",
    );
    writeFileSync(join(root, "a.ts"), "export const a = 2;");
    expect(
      (
        await coverage.boundary(
          "signoff",
          true,
          new AbortController().signal,
          () => {},
        )
      ).success,
    ).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("handoff scans once before and once after awaiting even when evidence is cached", async () => {
  const root = mkdtempSync(join(tmpdir(), "guardian-rescan-"));
  try {
    let scans = 0,
      calls = 0;
    const session = acceptanceSession(
      root,
      {
        assertConnected() {},
        async status() {
          calls++;
          return {
            scope: "affected",
            status: "PASS",
            ownerId: "owner",
            generation: 1,
            verifiedGeneration: 1,
            revision: snapshot(root).fingerprint,
            scopePending: false,
          };
        },
      },
      ["editor", "signoff"],
      "fixture",
      (path) => {
        scans++;
        return snapshot(path);
      },
    );
    const check = (role: string) =>
      session.boundary(role, false, new AbortController().signal, () => {});
    writeFileSync(join(root, "a.ts"), "export const a = 1;");
    expect((await check("editor")).success).toBe(true);
    expect(scans).toBe(3);
    const pending = check("signoff");
    writeFileSync(join(root, "b.ts"), "export const b = 1;");
    expect(await pending).toMatchObject({ reused: true, success: false });
    expect(scans).toBe(5);
    expect(calls).toBe(1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
