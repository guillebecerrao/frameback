import { describe, expect, it } from "vitest";
import type { Draft } from "./anchor";
import { keyboardInset, nudgeDraft } from "./viewport";

const draft = (start: number, end: number | null = null): Draft => ({ id: 1, start, end, region: null, entity: null });

describe("keyboardInset", () => {
  it("is 0 when the visual viewport fills the layout viewport", () => {
    expect(keyboardInset(844, { height: 844, offsetTop: 0 })).toBe(0);
  });
  it("is the covered height when the keyboard shrinks the visual viewport", () => {
    expect(keyboardInset(844, { height: 520, offsetTop: 0 })).toBe(324);
  });
  it("accounts for iOS scrolling the visual viewport inside the layout viewport", () => {
    expect(keyboardInset(844, { height: 520, offsetTop: 100 })).toBe(224);
  });
  it("never goes negative and ignores sub-pixel noise", () => {
    expect(keyboardInset(844, { height: 844, offsetTop: 0.4 })).toBe(0);
    expect(keyboardInset(800, { height: 844, offsetTop: 0 })).toBe(0);
  });
});

describe("nudgeDraft", () => {
  it("moves one frame forward and back", () => {
    const d = nudgeDraft(draft(1.5 / 24 + 1), 1, 24, 10);
    expect(d.start).toBeCloseTo(1 + 2.5 / 24, 6);
    expect(nudgeDraft(d, -1, 24, 10).start).toBeCloseTo(1 + 1.5 / 24, 6);
  });
  it("clamps at the first frame and at the end", () => {
    const first = draft(0.5 / 24);
    expect(nudgeDraft(first, -1, 24, 10)).toBe(first);
    const last = draft(9.99);
    expect(nudgeDraft(last, 1, 24, 10).start).toBeLessThan(10);
  });
  it("keeps a range valid", () => {
    const r = draft(1, 1 + 1 / 24);
    expect(nudgeDraft(r, 1, 24, 10)).toBe(r);
  });
});
