import { describe, expect, test } from "vitest";
import stack from "../alchemy.run";

describe("Alchemy stack", () => {
  test("can be loaded by the deployment runtime", () => {
    expect(stack).toBeDefined();
  });
});
