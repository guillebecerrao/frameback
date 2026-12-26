import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DAY_MS, historyView, type HistoryTarget } from "@core/history";
import { HistoryTable } from "../components/PostHistory";
import { historyRows } from "./history";

const OUT = Date.parse("2026-11-02T13:00:00.000Z");
const at = (days: number) => new Date(OUT + days * DAY_MS).toISOString();
const view = (days: number[], now: number, o: Partial<HistoryTarget> = {}) => historyView({
  account: "a", accountName: "@brand.a", network: "instagram", publishedAt: at(0), visibility: null, collaborators: { sent: 0, dropped: null },
  readings: days.map((d) => ({ at: at(d), askedAt: at(d), source: d === 7.1 ? "recovered" as const : "live" as const, numbers: { views: Math.round(d * 10), likes: 0, comments: null, shares: null, saves: d > 4 ? 3 : null, averageWatch: null } })), ...o,
}, OUT + now * DAY_MS);
const text = (h: ReturnType<typeof view>) => historyRows(h).map((r) => (r.kind === "reading" ? [r.label, r.late].filter(Boolean).join(", ") : r.text));

describe("the history of a post (BL-152)", () => {
  it("tells its age, what is late, what was missed and the stretches without readings", () => {
    expect(text(view([1.5, 2, 5.2, 7.1, 8, 12], 30))).toEqual([
      "Day 1, 12 hours late for day 1", "Day 2", "No readings from day 3 to day 4", "Day 5, 2 days late for day 3", "No reading on day 6", "Day 7", "Day 8", "No readings from day 9 to day 11", "Day 12", "Day 28: no reading yet",
    ]);
    expect(text(view([1, 9], 9))).toEqual(["Day 1", "Day 3: missed, no reading was taken", "Day 9, 2 days late for day 7"]);
    expect(text(view([], 0.5))).toEqual([]);
    expect(text(view([2], 3, { publishedAt: null }))).toEqual(["Age not known"]);
  });
  it("a figure that is not known is a dash and a 0 is a 0; what the network never gives has no column", () => {
    const h = view([1, 7.1], 8);
    const html = renderToStaticMarkup(createElement(HistoryTable, { h, rows: historyRows(h), now: OUT + 8 * DAY_MS }));
    expect(html).toContain("<td>0</td>");
    expect(html).toContain("–");
    expect(html).toContain("Recovered</span>");
    expect(html).not.toMatch(/Comments|Shares|Avg/);
  });
});
