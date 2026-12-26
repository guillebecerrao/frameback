import { afterEach, describe, expect, it, vi } from "vitest";
import { broadestFirst, foldId, foldPlan, groupOfTrack, LANE_GROUPS, withFolded } from "./lanes";
import { readCollapsed, saveCollapsed } from "./multicam";

const track = (id: string, ...types: string[]) => ({ id, items: types.map((type) => ({ type })) });

afterEach(() => vi.unstubAllGlobals());

describe("timeline lane groups and folds", () => {
  it("puts the producer's tracks in their group, unknown ones by what they hold, else Picture", () => {
    expect(groupOfTrack(track("cuts", "cut"))).toBe("picture");
    expect(groupOfTrack(track("speakers", "speaker"))).toBe("picture");
    expect(groupOfTrack(track("words", "word"))).toBe("text");
    expect(groupOfTrack(track("translation", "caption", "caption"))).toBe("text");
    expect(groupOfTrack(track("overlays", "overlay"))).toBe("picture");
    expect(groupOfTrack(track("empty"))).toBe("picture");
  });

  it("never names a lane in two groups", () => {
    const all = LANE_GROUPS.flatMap((g) => g.lanes);
    expect(new Set(all).size).toBe(all.length);
  });

  it("folds and unfolds only the lanes asked for", () => {
    const saved = new Set(["host", "track:gone"]);
    const next = withFolded(saved, [foldId.comments, "host"], true);
    expect([...next].sort()).toEqual(["host", "lane:comments", "track:gone"]);
    expect([...withFolded(next, ["host", foldId.comments], false)]).toEqual(["track:gone"]);
    expect([...saved]).toEqual(["host", "track:gone"]);
  });

  it("folds a group as one, a lone lane by itself, and unfolds both", () => {
    const plan = foldPlan([{ id: "review", lanes: ["lane:comments", "lane:changes"] }, { id: "audio", lanes: ["lane:audio"] }, { id: "text", lanes: [] }]);
    expect(plan.fold).toEqual(["group:review", "lane:audio"]);
    expect(plan.unfold).toEqual(["group:review", "lane:comments", "lane:changes", "group:audio", "lane:audio"]);
  });

  it("draws the lanes that cover the most first on a shared strip", () => {
    const film = [{ start: 0, end: 100 }];
    const animations = [{ start: 10, end: 20 }, { start: 50, end: 55 }];
    expect(broadestFirst([animations, film])).toEqual([...film, ...animations]);
  });

  it("starts unfolded, keeps the speakers' saved folds and survives a broken or missing storage", () => {
    expect([...readCollapsed()]).toEqual([]); // no localStorage at all
    let stored: string | null = null;
    vi.stubGlobal("localStorage", { getItem: () => stored, setItem: (_: string, v: string) => { stored = v; } });
    expect(readCollapsed().size).toBe(0);
    stored = '["host","__film"]'; // saved before lanes other than the speakers' could fold
    saveCollapsed(withFolded(readCollapsed(), [foldId.comments], true));
    expect([...readCollapsed()]).toEqual(["host", "__film", "lane:comments"]);
    stored = "not json";
    expect(readCollapsed().size).toBe(0);
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw new Error("full"); } });
    expect(() => saveCollapsed(new Set(["a"]))).not.toThrow();
  });
});
