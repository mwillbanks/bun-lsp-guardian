import { describe, expect, test } from "bun:test";
import { add, divide } from "./fixtures/math";

describe("math", () => {
  test("adds two numbers", () => {
    expect(add(2, 3)).toBe(5);
  });

  test("divides two numbers", () => {
    expect(divide(10, 2)).toBe(5);
  });
});
