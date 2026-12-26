/** The history of one post as rows (BL-152): its readings, the marks missed and the stretches without readings, by age. No DOM. */
import type { HistoryReadingView, HistoryTargetView } from "@core/history";

export type HistoryRow =
  | { kind: "reading"; r: HistoryReadingView; label: string; /** "2 days late" */ late: string | null }
  | { kind: "missed" | "waiting" | "gap"; text: string };

const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** "1 day", "7 hours": rounded down, so it never says more than it was. */
const lateness = (days: number) => (days >= 1 ? plural(Math.floor(days), "day") : plural(Math.floor(days * 24), "hour"));

export function historyRows(h: HistoryTargetView): HistoryRow[] {
  const out: HistoryRow[] = [];
  const missed = h.marks.filter((m) => m.state === "missed");
  const miss = (): HistoryRow => ({ kind: "missed", text: `Day ${missed.shift()!.day}: missed, no reading was taken` });
  let last: number | null = null;
  for (const r of h.readings) {
    const day = r.age === null ? null : Math.floor(r.age);
    let gap = last !== null && day !== null && day - last > 1;
    while (missed.length && day !== null && missed[0].day <= day) {
      out.push(miss());
      gap = false; // it already says so
    }
    if (gap) out.push({ kind: "gap", text: day! - last! === 2 ? `No reading on day ${last! + 1}` : `No readings from day ${last! + 1} to day ${day! - 1}` });
    out.push({ kind: "reading", r, label: day === null ? "Age not known" : `Day ${day}`, late: r.late ? `${lateness(r.age! - r.mark!)} late for day ${r.mark}` : null });
    last = day;
  }
  while (missed.length) out.push(miss());
  for (const m of h.marks) if (m.state === "waiting") out.push({ kind: "waiting", text: `Day ${m.day}: no reading yet` });
  return out;
}
