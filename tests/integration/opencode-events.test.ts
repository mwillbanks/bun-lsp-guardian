import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Journal,
  occurrence,
  subscription,
} from "../../packages/guardian/src/mcp/events";
import { publishReceipt } from "../../packages/benchmarks/field/broker";
import { delta } from "../../packages/opencode-guardian/src/delivery";

test("passive stream hands current scoped evidence across roles and invalidates stale receipts", () => {
  const dir = mkdtempSync(join(tmpdir(), "guardian-receipt-"));
  const mailbox = join(dir, "receipts");
  try {
    const filter = subscription({
      name: "guardian.evidence.changed",
      arguments: { autoVerify: false },
    });
    expect(filter.auto).toBeUndefined();
    const journal = new Journal(() => 0);
    const result = {
      ownerId: "owner",
      sequence: 1,
      transition: "pass",
      status: "PASS",
      workspaceStatus: "UNVERIFIED",
      pending: false,
      scope: "affected",
      selected: 2,
      revision: "current",
      text: "private",
    };
    const event = occurrence(
      journal.append(result, ["src/a.ts"])!.entry,
      filter,
    )!;
    publishReceipt(mailbox, event, "current");
    const raw = readFileSync(mailbox, "utf8");
    expect(raw).not.toContain("private");
    const receipt = JSON.parse(raw);
    expect(delta(receipt, "reviewer", "current")?.text).toContain(
      "PASS affected src/a.ts (2 suites)",
    );
    expect(delta(receipt, "editor", "current", event.eventId)).toBeUndefined();
    expect(delta(receipt, "signoff", "changed")).toBeUndefined();
    publishReceipt(mailbox, event, "changed");
    expect(existsSync(mailbox)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
