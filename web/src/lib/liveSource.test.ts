import { describe, expect, it } from "vitest";
import { nativeHls, parsePlaylist, segmentAt, toFetch } from "./liveSource";

const M3U = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:1", "#EXTINF:1.000,", "0.ts", "#EXTINF:1.000,", "1.ts", "#EXTINF:0.500,", "2.ts", "#EXT-X-ENDLIST", ""].join("\n");

describe("live source (BL-169 C1: a round version played with MSE where HLS is not native)", () => {
  it("reads the segment starts and the total from the playlist", () => {
    expect(parsePlaylist(M3U)).toEqual({ starts: [0, 1, 2], total: 2.5 });
  });

  it("leaves HLS to the browser only on Apple's WebKit or without MSE, not in a Chrome that claims it", () => {
    expect(nativeHls("maybe", "Apple Computer, Inc.", true)).toBe(true);
    expect(nativeHls("maybe", "Google Inc.", true)).toBe(false);
    expect(nativeHls("maybe", "Google Inc.", false)).toBe(true);
    expect(nativeHls("", "Apple Computer, Inc.", true)).toBe(false);
  });

  it("finds the segment of a time, clamped to the round", () => {
    const { starts, total } = parsePlaylist(M3U);
    expect([-1, 0, 0.99, 1, 2.2, 9].map((t) => segmentAt(starts, total, t))).toEqual([0, 0, 0, 1, 2, 2]);
  });

  it("asks for the segment under the playhead first, then a few ahead, never what it has", () => {
    expect(toFetch(3, 10, new Set([3, 4]), 4)).toEqual([5, 6, 7]);
    expect(toFetch(8, 10, new Set(), 4)).toEqual([8, 9]);
    expect(toFetch(0, 10, new Set([0, 1, 2, 3, 4]), 4)).toEqual([]);
  });
});
