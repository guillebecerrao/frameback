import { describe, expect, it } from "vitest";
import { moveTextEdge, moveTranscriptEdge, snapWordEnd, snapWordStart, stepTextEdge } from "./script-handles";

const T = "alpha beta  gamma delta";
//        0     6    10 12   17 18
describe("moveTranscriptEdge", () => {
  it("moves the dragged edge and keeps the other", () => {
    expect(moveTranscriptEdge(3, 6, "start", 1, 20)).toEqual([1, 6]);
    expect(moveTranscriptEdge(3, 6, "end", 9, 20)).toEqual([3, 9]);
  });
  it("never crosses the other edge: at least one word", () => {
    expect(moveTranscriptEdge(3, 6, "start", 9, 20)).toEqual([6, 6]);
    expect(moveTranscriptEdge(3, 6, "end", 0, 20)).toEqual([3, 3]);
  });
  it("clamps to the script", () => {
    expect(moveTranscriptEdge(3, 6, "start", -4, 20)).toEqual([0, 6]);
    expect(moveTranscriptEdge(3, 6, "end", 99, 20)).toEqual([3, 19]);
  });
});

describe("word snapping in a text field", () => {
  it("start snaps back to the start of the word it is in, or forward over whitespace", () => {
    expect(snapWordStart(T, 8)).toBe(6);
    expect(snapWordStart(T, 6)).toBe(6);
    expect(snapWordStart(T, 10)).toBe(12);
    expect(snapWordStart(T, 11)).toBe(12);
    expect(snapWordStart(T, 0)).toBe(0);
  });
  it("end snaps forward to the end of the word it is in, or back over whitespace", () => {
    expect(snapWordEnd(T, 8)).toBe(10);
    expect(snapWordEnd(T, 10)).toBe(10);
    expect(snapWordEnd(T, 11)).toBe(10);
    expect(snapWordEnd(T, 14)).toBe(17);
    expect(snapWordEnd(T, T.length)).toBe(T.length);
  });
  it("edges move by whole words and keep at least one word", () => {
    expect(moveTextEdge(T, 6, 10, "start", 1)).toEqual([0, 10]);
    expect(moveTextEdge(T, 6, 10, "end", 20)).toEqual([6, 23]);
    expect(moveTextEdge(T, 6, 10, "start", 20)).toEqual([6, 10]);
    expect(moveTextEdge(T, 6, 17, "end", 2)).toEqual([6, 10]);
  });
  it("keyboard steps one word at a time", () => {
    expect(stepTextEdge(T, 6, 10, "end", 1)).toEqual([6, 17]);
    expect(stepTextEdge(T, 6, 17, "end", -1)).toEqual([6, 10]);
    expect(stepTextEdge(T, 6, 10, "start", -1)).toEqual([0, 10]);
    expect(stepTextEdge(T, 6, 17, "start", 1)).toEqual([12, 17]);
    expect(stepTextEdge(T, 6, 10, "end", -1)).toEqual([6, 10]);
  });
});
