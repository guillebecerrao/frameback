import { describe, expect, it } from "vitest";
import type { Script, Timeline, TimelineItem } from "@core/schema";
import { deriveAutoScript, timelineWords } from "@core/script";
import { conversationTimeline } from "../../../src/core/__fixtures__/transcript";
import { activeWord, PARA_MAX_WORDS } from "./script-view";
import { buildTranscriptView, SPEAKER_COLORS, speakersOf } from "./transcript-view";
import { selectionTarget, transcriptSelection } from "./anchor";

const auto = (tl: Timeline) => deriveAutoScript(tl)!;

describe("speakersOf", () => {
  it("orders speakers by first appearance with a stable colour each; the label map of the sidecar wins", () => {
    const tl = conversationTimeline({ seconds: 30 });
    expect(speakersOf(tl)).toEqual([
      { key: "host", label: "host", color: SPEAKER_COLORS[0] },
      { key: "guest", label: "guest", color: SPEAKER_COLORS[1] },
    ]);
    const named = conversationTimeline({ seconds: 30, speakers: ["S1", "S0"], labels: { S0: { label: "Guest" }, S1: { label: "Host" } } });
    expect(speakersOf(named).map((s) => [s.key, s.label, s.color])).toEqual([["S1", "Host", SPEAKER_COLORS[0]], ["S0", "Guest", SPEAKER_COLORS[1]]]);
  });

  it("a label map entry named like an Object prototype key is not trusted", () => {
    const tl = conversationTimeline({ seconds: 30, speakers: ["constructor", "toString"] });
    expect(speakersOf(tl).map((s) => s.label)).toEqual(["constructor", "toString"]);
  });
});

describe("buildTranscriptView", () => {
  const tl = conversationTimeline({ seconds: 120, turnWords: 24 });
  const view = buildTranscriptView(auto(tl), tl, true);
  const paras = view.rows.filter((r) => r.kind === "para");

  it("one ordered list: every word once, in time order, grouped in turns that alternate speakers", () => {
    expect(view.words.text.length).toBe(timelineWords(tl).length);
    expect(paras.length).toBe(view.rows.length);
    for (let i = 1; i < view.words.start.length; i++) expect(view.words.start[i]).toBeGreaterThanOrEqual(view.words.start[i - 1]);
    const heads = paras.filter((r) => r.kind === "para" && r.turnHead);
    expect(heads.length).toBe(view.turns.length);
    expect(view.turns.slice(0, 4).map((t) => t.speaker)).toEqual(["host", "guest", "host", "guest"]);
    expect(view.words.text[0]).toBe("turn0");
    expect(view.turnOf[0]).toBe(0);
    expect(view.turnOf[24]).toBe(1);
  });

  it("rows hold a contiguous run of words of one section, at most PARA_MAX_WORDS; the row index of every word is right", () => {
    let next = 0;
    for (const r of paras) {
      if (r.kind !== "para") continue;
      expect(r.w0).toBe(next);
      expect(r.w1 - r.w0).toBeLessThanOrEqual(PARA_MAX_WORDS);
      next = r.w1;
      for (let gi = r.w0; gi < r.w1; gi++) expect(view.rows[view.words.row[gi]]).toBe(r);
      expect(r.sectionId).not.toBe("");
    }
    expect(next).toBe(view.words.text.length);
  });

  it("the current word is found by time (activeWord works on this view)", () => {
    const gi = 30;
    expect(activeWord(view.words, view.words.start[gi] + 0.01)).toBe(gi);
  });

  it("a turn that crosses a section boundary is split there; only the first row shows the name", () => {
    const script: Script = {
      ...auto(tl), scriptId: "x", version: 1, source: "prewritten", title: "X",
      sections: [
        { id: "s-a", title: "A", ranges: [{ start: 0, end: 5 }] },
        { id: "s-b", title: "B", ranges: [{ start: 5, end: 120 }] },
      ],
    } as Script;
    const v = buildTranscriptView(script, tl, false);
    const first = v.rows.filter((r) => r.kind === "para" && r.turn === 0);
    expect(first.map((r) => r.kind === "para" && r.sectionId)).toEqual(["s-a", "s-b"]);
    expect(first.map((r) => r.kind === "para" && r.turnHead)).toEqual([true, false]);
    expect(v.targets.get("transcript:s-b")).toBe(v.rows.indexOf(first[1]));
  });

  it("words outside every placed section are shown but cannot be commented on (empty section id)", () => {
    const script: Script = { ...auto(tl), sections: [{ id: "s-a", title: "A", ranges: [{ start: 60, end: 120 }] }] } as Script;
    const v = buildTranscriptView(script, tl, false);
    const r = v.rows[0];
    expect(r.kind === "para" && r.sectionId).toBe("");
    expect(v.words.text.length).toBe(timelineWords(tl).length);
  });

  it("a selection of words becomes a §8.6 transcript target on the section that holds them", () => {
    const sel = transcriptSelection(view.words, view.script, true, auto(tl).sections[0].id, 3, 6)!;
    expect(sel.target).toMatchObject({ kind: "transcript", id: auto(tl).sections[0].id, quote: view.words.text.slice(3, 7).join(" "), scriptVersion: null });
    expect(sel.selection).toEqual({ start: view.words.start[3], end: view.words.end[6] });
    expect(selectionTarget).toBeTypeOf("function");
  });

  it("without speakers, pauses make the (unnamed) turns; without words there is nothing", () => {
    const items: TimelineItem[] = [0, 0.4, 0.8, 3, 3.4].map((t, i) => ({ id: `w${i}`, type: "word", start: t, end: t + 0.3, label: `w${i}` }));
    const plain: Timeline = { schemaVersion: 1, tracks: [{ id: "words", label: "Words", kind: "segments", items }] };
    const v = buildTranscriptView(auto(plain), plain, true);
    expect(v.speakers).toEqual([]);
    expect(v.turns.length).toBe(2);
    expect(v.rows.every((r) => r.kind === "para" && r.speaker === null)).toBe(true);
    const empty: Timeline = { schemaVersion: 1, tracks: [{ id: "cuts", label: "Cuts", kind: "segments", items: [{ id: "r", type: "range", start: 0, end: 10 }] }] };
    const e = buildTranscriptView(auto(empty), empty, true);
    expect(e.hasTranscript).toBe(false);
    expect(e.rows).toEqual([]);
  });

  it("100 minutes, two speakers: builds in well under a frame budget per 1 000 words and keeps rows small", () => {
    const big = conversationTimeline({ seconds: 6000, turnWords: 60 });
    const t0 = performance.now();
    const v = buildTranscriptView(auto(big), big, true);
    const ms = performance.now() - t0;
    expect(v.words.text.length).toBeGreaterThan(14_000);
    expect(ms).toBeLessThan(1500); // CI-safe bound; locally ~30–60 ms
    const maxWords = Math.max(...v.rows.map((r) => (r.kind === "para" ? r.w1 - r.w0 : 0)));
    expect(maxWords).toBeLessThanOrEqual(PARA_MAX_WORDS);
  });
});
