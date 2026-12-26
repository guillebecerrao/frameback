import { describe, expect, it } from "vitest";
import type { ReloadSidecarsResult, SidecarsStatus } from "@core/api";
import { laterHides, rememberLater, reloadSummary, sidecarNoticeText } from "./sidecars";

const st = (timeline: SidecarsStatus["timeline"]["state"], script: SidecarsStatus["script"]["state"]): SidecarsStatus => ({
  timeline: { state: timeline, file: "v.timeline.json" }, script: { state: script, file: "v.script.json" }, available: true,
});
const result = (over: Partial<ReloadSidecarsResult>): ReloadSidecarsResult => ({
  review: {} as ReloadSidecarsResult["review"], reloaded: { timeline: true, script: false }, comments: { kept: 0, moved: [], detached: [] }, warnings: [], ...over,
});

describe("late sidecars wording (BL-119)", () => {
  it("names what is new or updated", () => {
    expect(sidecarNoticeText(st("new", "none"))).toBe("New transcript available.");
    expect(sidecarNoticeText(st("same", "changed"))).toBe("Updated script available.");
    expect(sidecarNoticeText(st("new", "new"))).toBe("New transcript and script available.");
    expect(sidecarNoticeText(st("changed", "new"))).toBe("New transcript and script available.");
  });

  it("says what happened to the comments, and flags detached ones", () => {
    expect(reloadSummary(result({}))).toEqual({ text: "Loaded the new transcript.", tone: "info" });
    expect(reloadSummary(result({ reloaded: { timeline: false, script: true }, comments: { kept: 2, moved: ["c-0003"], detached: [] } })).text)
      .toBe("Loaded the new script. 3 comments on the script kept their place.");
    const d = reloadSummary(result({ comments: { kept: 1, moved: [], detached: ["c-0002"] } }));
    expect(d).toEqual({ text: "Loaded the new transcript. 1 comment on the script kept its place. 1 comment no longer matches the new text and is marked detached.", tone: "warn" });
    expect(reloadSummary(result({ reloaded: { timeline: false, script: false }, warnings: ["v.timeline.json could not be loaded: x"] })))
      .toEqual({ text: "Nothing was loaded. v.timeline.json could not be loaded: x", tone: "warn" });
  });
});

describe("Later is remembered until the sidecar changes again (BL-161)", () => {
  const memory = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }; };
  const at = (tl: string, sc?: string): SidecarsStatus => ({
    timeline: { state: "changed", file: "v.timeline.json", mtime: tl }, script: { state: sc ? "changed" : "none", file: "v.script.json", ...(sc ? { mtime: sc } : {}) }, available: true,
  });

  it("hides the notice for the same files, on this review only, and shows it again when one changes", () => {
    const store = memory();
    const a = at("2026-12-01T10:00:00.000Z");
    expect(laterHides(store, "r1", a)).toBe(false);
    rememberLater(store, "r1", a);
    expect(laterHides(store, "r1", at("2026-12-01T10:00:00.000Z"))).toBe(true); // a new page, same files
    expect(laterHides(store, "r2", a)).toBe(false);
    expect(laterHides(store, "r1", at("2026-12-01T10:05:00.000Z"))).toBe(false);
    expect(laterHides(store, "r1", at("2026-12-01T10:00:00.000Z", "2026-12-01T11:00:00.000Z"))).toBe(false);
  });

  it("works without storage (private mode): nothing is hidden, nothing throws", () => {
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
    expect(() => rememberLater(broken, "r1", at("x"))).not.toThrow();
    expect(laterHides(broken, "r1", at("x"))).toBe(false);
    expect(laterHides(null, "r1", at("x"))).toBe(false);
  });
});
