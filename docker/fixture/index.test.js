import { expect, test } from "bun:test";
import { answer } from "./index";
test("answer", () => expect(answer).toBe(42));
