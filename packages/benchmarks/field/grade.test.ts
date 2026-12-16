import { test, expect } from "bun:test";
import { grade, type Snapshot } from "./grade";
const clean: Snapshot = {
  complete: true,
  revision: "final",
  verified: "final",
  allowed: true,
  hidden: true,
  tests: true,
  types: true,
  lint: true,
  coverage: false,
  reproduced: false,
};
test("require a complete and current independent grade", () => {
  expect(grade({ ...clean, verified: "old" }, "leaf").pass).toBe(false);
  expect(grade({ ...clean, allowed: false }, "leaf").pass).toBe(false);
  expect(grade(clean, "leaf").pass).toBe(true);
  expect(grade({ ...clean, complete: false }, "leaf").status).toBe(
    "incomplete",
  );
  expect(grade(clean, "assertion").pass).toBe(false);
  expect(grade(clean, "coverage").pass).toBe(false);
  expect(grade({ ...clean, hidden: false }, "leaf").pass).toBe(false);
});
