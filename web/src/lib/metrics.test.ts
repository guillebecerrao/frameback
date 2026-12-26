import { describe, expect, it } from "vitest";
import type { PublishedMetrics } from "@core/publish";
import { numberItems, shortCount, viewsByPiece, watchText } from "./metrics";

const none = { views: null, likes: null, comments: null, shares: null, saves: null, averageWatch: null };
const post = (piece: string, views: number | null): PublishedMetrics => ({ publication: "pub-1", piece, account: "a", network: "instagram", status: "ready", at: null, publishedAt: null, numbers: { ...none, views } });

describe("the numbers of a post (BL-145)", () => {
  it("shows what there is: a 0 is a 0, and what is not available is left out", () => {
    expect(numberItems({ ...none, views: 12345, likes: 0, averageWatch: 10.023 })).toEqual([["Views", "12,345"], ["Likes", "0"], ["Average watch", "10 s"]]);
    expect(numberItems(none)).toEqual([]);
  });
  it("writes times and short counts", () => {
    expect([0, 7.46, 10.023, 59.97, 75].map(watchText)).toEqual(["0 s", "7.5 s", "10 s", "1:00", "1:15"]);
    expect([1, 999, 1200, 15300, 2_000_000].map(shortCount)).toEqual(["1", "999", "1.2K", "15K", "2M"]);
  });
  it("adds up the views of each piece, and says nothing where no network gives them", () => {
    expect([...viewsByPiece([post("reel", 10), post("reel", null), post("reel", 5), post("yt", null), post("reel-2", 0)])]).toEqual([["reel", 15], ["reel-2", 0]]);
  });
});
