import { describe, expect, it } from "vitest";
import type { Script, Timeline, TimelineItem } from "@core/schema";
import {
  PARA_MAX_WORDS, activeSection, activeWord, buildScriptView, estimateRowHeight, resolveScriptDoc, rowSeekTime, type ScriptRow,
} from "./script-view";

/** One word every 0.5 s from `from` (0.4 s long), labelled w<i>, optional sentence end every `sentence` words. */
function words(from: number, to: number, opts: { speaker?: (t: number) => string; sentence?: number } = {}): TimelineItem[] {
  const out: TimelineItem[] = [];
  for (let t = from, i = 0; t < to - 1e-9; t += 0.5, i++) {
    const label = `w${out.length}${opts.sentence && (i + 1) % opts.sentence === 0 ? "." : ""}`;
    out.push({ id: `word:${out.length}`, type: "word", start: t, end: t + 0.4, label, meta: opts.speaker ? { speaker: opts.speaker(t) } : {} });
  }
  return out;
}

const timeline = (items: TimelineItem[], extra: Timeline["tracks"] = []): Timeline => ({
  schemaVersion: 1, video: "v.mp4", duration: 40, origin: "sidecar",
  tracks: [{ id: "words", label: "Words", kind: "segments", items }, ...extra],
} as Timeline);

const base = (over: Partial<Script> = {}): Script => ({
  schemaVersion: 1, kind: "frameback.script", scriptId: "demo", version: 2, source: "prewritten",
  video: { file: "v.mp4", duration: 40, hash: null }, title: "Demo",
  sections: [
    { id: "s-a", title: "A", ranges: [{ start: 0, end: 10 }, { start: 20, end: 25 }] },
    { id: "s-b", title: "B", ranges: [{ start: 10, end: 20 }] },
    { id: "s-cut", title: "Cut", ranges: [], omitted: true },
  ],
  guidelines: [{ id: "g-1", section: null, text: "global" }, { id: "g-2", section: "s-b", text: "b only" }],
  decisions: [{ id: "d-1", section: "s-a", text: "keep", status: "active" }],
  animations: [
    { id: "a-1", section: "s-a", kind: "card", label: "Card", start: 3, end: 5 },
    { id: "a-2", section: null, kind: "zoom", label: "Zoom", start: 12 }, // placed by time → s-b
    { id: "a-3", section: null, kind: "title", label: "Outro", start: 39 }, // no section at 39 → global
    { id: "a-4", section: "s-cut", kind: "card", label: "Gone", start: 30 },
  ],
  directions: [{ id: "r-1", section: "s-a", kind: "recording", text: "medium shot" }],
  ...over,
} as Script);

const kinds = (rows: ScriptRow[]) => rows.map((r) => r.kind === "section" ? `S:${r.section.id}` : r.kind === "anim" ? `A:${r.anim.id}` : r.kind === "para" ? `P:${r.w1 - r.w0}` : r.kind);

describe("buildScriptView: sections → rows", () => {
  const view = buildScriptView(base(), timeline(words(0, 25)));

  it("keeps section order, interleaves animations at their time and separates ranges", () => {
    expect(kinds(view.rows)).toEqual([
      "head",
      "S:s-a", "P:6", "A:a-1", "P:14", "range", "P:10", // a-1 at 3 s cuts the first paragraph; 2nd range after a separator
      "S:s-b", "P:4", "A:a-2", "P:16",
      "S:s-cut", "A:a-4", // omitted: header + its animation, no transcript
    ]);
  });

  it("puts global items and animations without a section in the header", () => {
    const head = view.rows[0];
    expect(head.kind === "head" && head.guidelines.map((g) => g.id)).toEqual(["g-1"]);
    expect(head.kind === "head" && head.animations.map((a) => a.id)).toEqual(["a-3"]);
    const sb = view.rows[view.sectionRow.get("s-b")!];
    expect(sb.kind === "section" && sb.guidelines.map((g) => g.id)).toEqual(["g-2"]);
    const sa = view.rows[view.sectionRow.get("s-a")!];
    expect(sa.kind === "section" && [sa.decisions.length, sa.directions.length, sa.words]).toEqual([1, 1, 30]);
  });

  it("maps every word to its row and every object to a target row", () => {
    for (let gi = 0; gi < view.words.text.length; gi++) {
      const row = view.rows[view.words.row[gi]];
      expect(row.kind === "para" && gi >= row.w0 && gi < row.w1).toBe(true);
    }
    expect(view.targets.get("section:s-b")).toBe(view.sectionRow.get("s-b"));
    expect(view.rows[view.targets.get("animation:a-2")!].kind).toBe("anim");
    expect(view.targets.get("guideline:g-1")).toBe(0);
    expect(view.targets.get("decision:d-1")).toBe(view.sectionRow.get("s-a"));
    expect(view.targets.get("transcript:s-a")).toBe(view.sectionRow.get("s-a"));
  });

  it("cuts paragraphs on long pauses, speaker changes, sentence ends and the word cap", () => {
    const gap = buildScriptView(base({ animations: [] }), timeline([...words(0, 3), ...words(5, 8)]));
    expect(kinds(gap.rows).filter((k) => k.startsWith("P"))).toEqual(["P:6", "P:6"]);
    const spk = buildScriptView(base({ animations: [] }), timeline(words(0, 6, { speaker: (t) => (t < 2 ? "a" : "b") })));
    expect(kinds(spk.rows).filter((k) => k.startsWith("P"))).toEqual(["P:4", "P:8"]);
    const long = buildScriptView(base({ animations: [], sections: [{ id: "s-a", title: "A", ranges: [{ start: 0, end: 40 }] }] } as Partial<Script>), timeline(words(0, 40)));
    expect(kinds(long.rows).filter((k) => k.startsWith("P"))).toEqual([`P:${PARA_MAX_WORDS}`, "P:20"]);
    const sent = buildScriptView(base({ animations: [], sections: [{ id: "s-a", title: "A", ranges: [{ start: 0, end: 40 }] }] } as Partial<Script>), timeline(words(0, 40, { sentence: 25 })));
    expect(kinds(sent.rows).filter((k) => k.startsWith("P"))).toEqual(["P:25", "P:25", "P:25", "P:5"]);
  });

  it("notes sections without speech only when the timeline has a transcript", () => {
    const silent = buildScriptView(base({ animations: [] }), timeline(words(0, 10)));
    expect(kinds(silent.rows)).toContain("note");
    const none = buildScriptView(base({ animations: [] }), null);
    expect(none.hasTranscript).toBe(false);
    expect(kinds(none.rows)).toEqual(["head", "S:s-a", "range", "S:s-b", "S:s-cut"]);
  });
});

describe("active word / section by time", () => {
  const view = buildScriptView(base(), timeline(words(0, 25)));
  const at = (t: number) => { const gi = activeWord(view.words, t); return gi < 0 ? null : view.words.text[gi]; };

  it("finds the word being spoken, holding it through short pauses", () => {
    expect(at(0)).toBe("w0");
    expect(at(0.45)).toBe("w0"); // between w0 (ends 0.4) and w1 (starts 0.5)
    expect(at(1.2)).toBe("w2");
    expect(at(-1)).toBe(null);
    expect(at(26)).toBe(null); // past the last word + hold
  });

  it("follows video time across sections shown out of time order", () => {
    // s-a shows 0–10 then 20–25 before s-b (10–20): display order differs from time order
    const gi = activeWord(view.words, 21);
    expect(view.words.start[gi]).toBe(21);
    expect(view.rows[view.words.row[gi]].kind === "para" && (view.rows[view.words.row[gi]] as { sectionId: string }).sectionId).toBe("s-a");
    expect(activeSection(view, 21)).toBe("s-a");
    expect(activeSection(view, 15)).toBe("s-b");
    expect(activeSection(view, 30)).toBe(null);
  });

  it("seek times of rows", () => {
    const sa = view.rows[view.sectionRow.get("s-a")!];
    expect(rowSeekTime(sa)).toBe(0);
    expect(rowSeekTime(view.rows[view.sectionRow.get("s-cut")!])).toBe(null); // omitted: no seek
    expect(rowSeekTime(view.rows[view.targets.get("animation:a-1")!])).toBe(3);
    expect(rowSeekTime(view.rows.find((r) => r.kind === "range")!)).toBe(20);
  });

  it("estimates taller rows for longer paragraphs and narrower panes", () => {
    const para = view.rows.find((r) => r.kind === "para")!;
    expect(estimateRowHeight(para, 300, view.words)).toBeGreaterThanOrEqual(estimateRowHeight(para, 900, view.words));
  });
});

describe("resolveScriptDoc", () => {
  it("prefers the frozen script, falls back to the auto-script, else nothing", () => {
    const s = base();
    expect(resolveScriptDoc(s, null)).toEqual({ script: s, auto: false });
    const auto = resolveScriptDoc(null, timeline(words(0, 5)));
    expect(auto?.auto).toBe(true);
    expect(auto?.script.sections.map((x) => x.title)).toEqual(["Transcript"]);
    expect(resolveScriptDoc(null, null)).toBe(null);
  });

  it("builds a 20 000-word view quickly", () => {
    const many = words(0, 10_000);
    const big = base({ animations: [], sections: [{ id: "s-a", title: "All", ranges: [{ start: 0, end: 10_000 }] }] } as Partial<Script>);
    const t0 = performance.now();
    const view = buildScriptView(big, timeline(many));
    const ms = performance.now() - t0;
    expect(view.words.text.length).toBe(20_000);
    expect(ms).toBeLessThan(500);
    const t1 = performance.now();
    for (let i = 0; i < 10_000; i++) activeWord(view.words, i);
    expect(performance.now() - t1).toBeLessThan(50);
  });
});
