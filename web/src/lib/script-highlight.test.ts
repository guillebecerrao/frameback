import { afterEach, describe, expect, it, vi } from "vitest";
import type { Highlight } from "./anchor";
import {
  clearHighlights, getHighlightState, getTouchResult, hasTouchHighlight, lockHighlight, retargetHighlight, getTouchOrigin, setLiveHighlight, setTouchHighlight,
  splitPieces, subscribeHighlight, textRangeIn, unlockHighlight, wordRangeIn,
} from "./script-highlight";

const tr = (g0: number, g1: number, id = "s-1"): Highlight => ({ kind: "transcript", id, g0, g1 });

afterEach(() => clearHighlights());

describe("highlight layers", () => {
  it("live selection is drawn and cleared with the native selection", () => {
    setLiveHighlight(tr(2, 4), { start: 1, end: 2 });
    expect(getHighlightState()).toMatchObject({ highlight: tr(2, 4), span: { start: 1, end: 2 }, phase: "live" });
    setLiveHighlight(null, null);
    expect(getHighlightState().highlight).toBeNull();
  });
  it("locking keeps the highlight and its time range when the native selection collapses (focus moves to the composer)", () => {
    setLiveHighlight(tr(2, 4), { start: 1, end: 2 });
    lockHighlight();
    setLiveHighlight(null, null); // selectionchange after the composer took focus
    expect(getHighlightState()).toMatchObject({ highlight: tr(2, 4), span: { start: 1, end: 2 }, phase: "locked" });
    unlockHighlight(); // sent or cancelled
    expect(getHighlightState().highlight).toBeNull();
    expect(getHighlightState().span).toBeNull();
  });
  it("a touch selection wins over the live one and exposes its target", () => {
    const result = { target: { kind: "transcript", id: "s-1", quote: "a b" } } as never;
    setLiveHighlight(tr(0, 0), null);
    setTouchHighlight(tr(5, 6), { start: 3, end: 4 }, result);
    expect(getHighlightState().highlight).toEqual(tr(5, 6));
    expect(hasTouchHighlight()).toBe(true);
    expect(getTouchResult()).toBe(result);
    setTouchHighlight(null, null);
    expect(hasTouchHighlight()).toBe(false);
    expect(getHighlightState().highlight).toEqual(tr(0, 0));
  });
  it("locking a touch selection survives dropping it", () => {
    setTouchHighlight(tr(5, 6), { start: 3, end: 4 });
    lockHighlight();
    setTouchHighlight(null, null);
    expect(getHighlightState()).toMatchObject({ highlight: tr(5, 6), phase: "locked" });
  });
  it("notifies subscribers only when something changed", () => {
    const fn = vi.fn();
    const off = subscribeHighlight(fn);
    setLiveHighlight(tr(1, 1), null);
    const h = getHighlightState().highlight;
    setLiveHighlight(h, null); // same highlight object, new layer: phase/span identical -> no change
    expect(fn).toHaveBeenCalledTimes(1);
    clearHighlights();
    expect(fn).toHaveBeenCalledTimes(2);
    off();
  });
});

describe("where the highlight lands", () => {
  it("clamps transcript words to a paragraph [w0, w1)", () => {
    expect(wordRangeIn(tr(3, 9), "s-1", 5, 8)).toEqual([5, 7]);
    expect(wordRangeIn(tr(3, 9), "s-1", 10, 12)).toBeNull();
    expect(wordRangeIn(tr(3, 9), "other", 0, 20)).toBeNull();
    expect(wordRangeIn(null, "s-1", 0, 20)).toBeNull();
  });
  it("finds the offsets inside one text field", () => {
    const h: Highlight = { kind: "text", id: "s-1", field: "text", start: 4, end: 9 };
    expect(textRangeIn(h, "s-1", "text")).toEqual([4, 9]);
    expect(textRangeIn(h, "s-1", "purpose")).toBeNull();
  });
  it("splits text at comment marks and the highlight, keeping every character once", () => {
    const text = "Every review round costs a day";
    const pieces = splitPieces(text, [{ start: 6, end: 12, ids: ["c-1"] }], [9, 18]);
    expect(pieces.map((p) => text.slice(p.start, p.end)).join("")).toBe(text);
    expect(pieces.filter((p) => p.sel).map((p) => text.slice(p.start, p.end)).join("")).toBe("iew round");
    expect(pieces.find((p) => p.ids)?.ids).toEqual(["c-1"]);
    expect(splitPieces(text, [], null)).toEqual([{ start: 0, end: text.length, ids: null, sel: false }]);
  });
});

describe("retargetHighlight (selection handles, BL-082)", () => {
  const result = { target: { kind: "transcript", id: "s-1", quote: "x" } } as never;
  it("takes over a mouse selection as the touch layer, marked as made by the handles", () => {
    setLiveHighlight(tr(2, 4), { start: 1, end: 2 });
    retargetHighlight(tr(2, 6), { start: 1, end: 3 }, result);
    expect(getHighlightState()).toMatchObject({ highlight: tr(2, 6), span: { start: 1, end: 3 }, phase: "touch" });
    expect(getTouchOrigin()).toBe("handles");
    expect(getTouchResult()).toBe(result);
    setTouchHighlight(null, null);
    expect(getTouchOrigin()).toBe("touch");
  });
  it("keeps the finger as origin when the touch selection already existed", () => {
    setTouchHighlight(tr(5, 6), null, result);
    retargetHighlight(tr(4, 6), null, result);
    expect(getTouchOrigin()).toBe("touch");
  });
  it("while composing it moves the locked layer only", () => {
    setTouchHighlight(tr(5, 6), { start: 3, end: 4 }, result);
    lockHighlight();
    setTouchHighlight(null, null);
    retargetHighlight(tr(5, 9), { start: 3, end: 6 }, result);
    expect(getHighlightState()).toMatchObject({ highlight: tr(5, 9), span: { start: 3, end: 6 }, phase: "locked" });
    expect(hasTouchHighlight()).toBe(false);
    unlockHighlight();
    expect(getHighlightState().highlight).toBeNull();
  });
});
