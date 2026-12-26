import { afterEach, describe, expect, it, vi } from "vitest";
import { isCoarsePointer } from "./touch";

describe("isCoarsePointer", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("is false without a window (SSR / node)", () => {
    expect(isCoarsePointer()).toBe(false);
  });

  it("follows the (pointer: coarse) media query", () => {
    for (const coarse of [true, false]) {
      vi.stubGlobal("window", { matchMedia: (q: string) => ({ matches: coarse && q === "(pointer: coarse)" }) });
      expect(isCoarsePointer()).toBe(coarse);
    }
  });
});
