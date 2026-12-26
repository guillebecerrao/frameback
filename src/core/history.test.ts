// BL-152: the rules of the history of results. Facts in, marks out; a 0 is a 0 and an unknown is never one.
import { describe, expect, it } from "vitest";
import { DAY_MS, clockOf, hashtagsOf, historyCsv, historyView, isDue, isNewReading, unreadMark, type HistoryRecord, type HistoryTarget } from "./index.js";

const OUT = Date.parse("2026-11-02T13:00:00.000Z"); // a Monday
const at = (days: number) => new Date(OUT + days * DAY_MS).toISOString();
const reading = (days: number, views: number | null = 10, source: "live" | "recovered" = "live") => ({ at: at(days), askedAt: at(days + 0.01), source, numbers: { views, likes: 0, comments: null, shares: null, saves: null, averageWatch: null } });
const target = (readings: HistoryTarget["readings"], o: Partial<HistoryTarget> = {}): HistoryTarget => ({ account: "a-ig", accountName: "@brand.a", network: "instagram", publishedAt: at(0), visibility: null, collaborators: { sent: 0, dropped: null }, readings, ...o });
const states = (t: HistoryTarget, day: number, stopped = false) => historyView(t, OUT + day * DAY_MS, stopped).marks.map((m) => m.state);

describe("what is a reading", () => {
  it("one per day of age, from the first day to the 28th; numbers from before a mark do not reach it", () => {
    expect(isNewReading([], OUT, at(0.99))).toBe(false);
    expect(isNewReading([], OUT, at(1))).toBe(true);
    expect(isNewReading([reading(1)], OUT, at(1.9))).toBe(false);
    expect(isNewReading([reading(1)], OUT, at(2))).toBe(true);
    expect(isNewReading([reading(28)], OUT, at(29))).toBe(false);
    expect(isNewReading([reading(40)], OUT, at(28.1))).toBe(true); // recovered: earlier than what there is
    expect(isNewReading([reading(1.9)], OUT, at(1.02))).toBe(true); // recovered: on time, where there was a late one
    expect(isNewReading([reading(1.9)], OUT, at(1.5))).toBe(false);
    expect(isDue([reading(27)], OUT, OUT + 28 * DAY_MS)).toBe(true);
    expect(isDue([reading(28)], OUT, OUT + 60 * DAY_MS)).toBe(false);
    expect(isDue([], OUT, OUT + 60 * DAY_MS)).toBe(true);
  });
  it("marks: one reading stands for the latest mark only; late says so; the others are missed", () => {
    const v = historyView(target([reading(1.1), reading(9)]), OUT + 9 * DAY_MS);
    expect(v.readings.map((r) => [r.mark, r.late, Math.round(r.age! * 10) / 10])).toEqual([[1, false, 1.1], [7, true, 9]]);
    expect(v.marks.map((m) => m.state)).toEqual(["taken", "missed", "taken", "upcoming"]);
    expect(states(target([]), 0.5)).toEqual(["upcoming", "upcoming", "upcoming", "upcoming"]);
    expect(states(target([]), 2)).toEqual(["waiting", "upcoming", "upcoming", "upcoming"]);
    expect(states(target([reading(1)]), 30)).toEqual(["taken", "missed", "missed", "waiting"]);
    expect(states(target([reading(1)]), 60, true)).toEqual(["taken", "missed", "missed", "missed"]);
  });
  it("without the date it went out nothing is claimed", () => {
    const v = historyView(target([reading(5)], { publishedAt: null }), OUT + 9 * DAY_MS);
    expect(v).toMatchObject({ marks: [], readings: [{ age: null, mark: null, late: false }] });
    expect(unreadMark(target([], { publishedAt: null }), OUT + 99 * DAY_MS)).toBeNull();
  });
  it("a recovered reading on time takes the mark of a late one, which stays", () => {
    expect(unreadMark(target([reading(1), reading(3), reading(10)]), OUT + 10 * DAY_MS)).toBe(7);
    const v = historyView(target([reading(10), reading(7.05, 5, "recovered")]), OUT + 10 * DAY_MS);
    expect(v.readings.map((r) => [r.mark, r.late, r.recovered])).toEqual([[7, false, true], [null, false, false]]);
    expect(unreadMark(target([reading(1), reading(3), reading(7)]), OUT + 10 * DAY_MS)).toBeNull();
  });
});

describe("the export", () => {
  const rec = (o: Partial<HistoryRecord> = {}): HistoryRecord => ({
    version: 1, id: `pub-${"1".repeat(24)}`, kind: "published", project: "demo", piece: "reel", connection: "brand", connectionId: `con-${"2".repeat(24)}`, provider: "fake",
    features: { notedAt: at(0), noted: "publishing", tags: { topic: { values: ["=HYPERLINK(\"x\")", "ai"], by: "agent" }, format: { values: [], by: "owner" }, style: { values: [], by: null } }, duration: 12.345, sha256: "ab", cover: { kind: "frame", at: 1.5 }, scheduledFor: at(-0.01), timeZone: "America/Santiago" },
    targets: [target([reading(1, 0), reading(8, null)])], ...o,
  });
  const csv = (records: HistoryRecord[], unreadable: string[] = []) => historyCsv({ records, unreadable, now: OUT + 8 * DAY_MS, stopped: () => false, sentTo: () => ({ text: "Hi #one #Dos", title: undefined }) });
  /** a small reader, enough for what is written */
  const parse = (text: string) => {
    const rows = text.replace(/^\uFEFF/, "").trimEnd().split("\r\n").map((l) => [...l.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^,]*))/g)].map((m) => (m[1] !== undefined ? m[1].replace(/""/g, '"') : m[2])));
    return rows.slice(1).map((r) => Object.fromEntries(rows[0].map((c, i) => [c, r[i]])));
  };
  it("no formula either when the sheet splits by semicolon, tab or line", () => {
    const account = (accountName: string) => csv([rec({ targets: [target([], { accountName, publishedAt: null })] })]);
    for (const [text, safe] of [["a;=1+1;b", "a;'=1+1;b"], ["a\t+1", "a\t'+1"], ["a\n @x", "a\n '@x"], ["a\r\n-1", "a\r\n'-1"], ['a;"=1', `a;""'=1`], ["a;b-c=d", "a;b-c=d"]]) expect(account(text), text).toContain(safe);
  });

  it("one row per reading and missed mark; 0 is 0, unknown is empty, and no cell is a formula", () => {
    const rows = parse(csv([rec()]));
    expect(rows.map((r) => [r.target_day, r.reading, r.views, r.late])).toEqual([["1", "taken", "0", "no"], ["3", "missed", "", ""], ["7", "taken", "", "yes"]]);
    expect(rows[0]).toMatchObject({ account: "'@brand.a", topic: `'=HYPERLINK("x"); ai`, topic_by: "agent", format: "(none)", format_by: "owner", style: "", style_by: "", weekday: "Monday", hour: "10", text_length: "12", hashtag_count: "2", hashtags: "'#one #Dos".replace("'", ""), duration_seconds: "12.345", cover_second: "1.5", age_days: "1" });
  });
  it("what cannot be read and what is not known to be out are told", () => {
    const rows = parse(csv([rec({ targets: [target([], { publishedAt: null })] })], ["pub-x"]));
    expect(rows.map((r) => [r.publication.slice(0, 5), r.reading, r.weekday])).toEqual([["pub-1", "not known to be out", ""], ["pub-x", "this history file cannot be read", ""]]);
  });
  it("the clock of a zone, and hashtags", () => {
    expect(clockOf("2026-11-02T02:30:00.000Z", "America/Santiago")).toEqual({ weekday: "Sunday", hour: 23 });
    expect(clockOf(at(0), "Not/AZone")).toBeNull();
    expect(hashtagsOf("a#b #año2 #a #a https://x.test/&#39;")).toEqual(["#año2", "#a"]);
  });
});
