// BL-123: "← Reviews" from a review opened from the list goes back to the list (desktop and phone use the same target).
import { describe, expect, it } from "vitest";
import { backTarget } from "./TopBar";
import type { FrameContext } from "./AppShell";

const frame = (section: "review" | "publish" | null, project = true): FrameContext =>
  ({
    mode: "rail-wide",
    homeHref: "/",
    project: project ? { path: "demo", name: "Demo" } : null,
    piece: "reel",
    pieces: [],
    items: [
      { id: "home", label: "Projects", href: "/", icon: () => null, current: false },
      { id: "review", label: "Review", href: "/p/demo/review?list=1", icon: () => null, current: section === "review" },
      { id: "publish", label: "Publish", href: "/p/demo/publish/reel", icon: () => null, current: section === "publish" },
    ],
  }) as unknown as FrameContext;

describe("backTarget", () => {
  it("a review of the Review section goes back to its list, labelled Reviews", () => {
    expect(backTarget(frame("review"))).toEqual({ href: "/p/demo/review?list=1", label: "Reviews" });
  });
  it("a cover opened from Publish goes back to Publish", () => {
    expect(backTarget(frame("publish"))).toEqual({ href: "/p/demo/publish/reel", label: "Publish" });
  });
  it("outside a project frame (reviewer link, bare open): nothing", () => {
    expect(backTarget(null)).toBeNull();
    expect(backTarget(frame("review", false))).toBeNull();
  });
});
