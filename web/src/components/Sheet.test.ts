import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FLING, nextSnap, resolveActiveTab, snapFromDrag, TAP_SLOP } from "../lib/sheet";
import { Sheet, type SheetTab } from "./Sheet";

const comments: SheetTab = { id: "comments", label: "Comments", badge: 3, render: () => createElement("p", null, "comment cards") };
const render = (tabs: SheetTab[], extra: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(Sheet, { label: "Review panels", tabs, snap: "half", onSnap: () => {}, ...extra }));

describe("sheet snapping", () => {
  it("cycles peek -> half -> full -> peek on tap", () => {
    expect(nextSnap("peek")).toBe("half");
    expect(nextSnap("half")).toBe("full");
    expect(nextSnap("full")).toBe("peek");
  });

  it("treats a tiny drag as a tap", () => {
    expect(snapFromDrag("peek", TAP_SLOP - 1)).toBe("half");
  });

  it("drags up to open and down to close, one step at a time", () => {
    expect(snapFromDrag("peek", -60)).toBe("half");
    expect(snapFromDrag("half", -60)).toBe("full");
    expect(snapFromDrag("full", 60)).toBe("half");
    expect(snapFromDrag("half", 60)).toBe("peek");
  });

  it("clamps at the ends and flings across two steps", () => {
    expect(snapFromDrag("full", -60)).toBe("full");
    expect(snapFromDrag("peek", 60)).toBe("peek");
    expect(snapFromDrag("peek", -FLING)).toBe("full");
    expect(snapFromDrag("full", FLING)).toBe("peek");
  });
});

describe("sheet tabs", () => {
  it("falls back to the first tab when the requested one does not exist", () => {
    expect(resolveActiveTab([{ id: "a" }, { id: "b" }], "zzz")?.id).toBe("a");
    expect(resolveActiveTab([{ id: "a" }, { id: "b" }], "b")?.id).toBe("b");
    expect(resolveActiveTab([], "a")).toBeUndefined();
  });

  it("shows Comments first, selected, with its badge", () => {
    const html = render([comments]);
    expect(html).toContain('role="tab"');
    expect(html).toMatch(/aria-selected="true"[^>]*>Comments<span class="count">3<\/span>/);
    expect(html).toContain("comment cards");
    expect(html).toContain('data-snap="half"');
  });

  it("adding a tab is one array entry: no change to the sheet or the page grid", () => {
    const empty: SheetTab = { id: "scratch", label: "Scratch", render: () => null };
    const html = render([comments, empty]);
    expect(html.indexOf("Comments")).toBeLessThan(html.indexOf("Scratch"));
    expect(html.match(/role="tab"/g)).toHaveLength(2);
    // Only the visible panel is mounted until it is first shown.
    expect(html.match(/role="tabpanel"/g)).toHaveLength(1);
    const switched = render([comments, empty], { activeTab: "scratch" });
    expect(switched).toMatch(/aria-selected="true"[^>]*>Scratch/);
    expect(switched).not.toContain("comment cards");
  });
});
