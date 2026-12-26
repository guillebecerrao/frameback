import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Anchor, Comment, Review, Script, SCRIPT_LIMITS, Timeline, type ScriptTarget } from "./schema.js";
import {
  deriveAutoScript,
  deriveRangesFromBeats,
  findTarget,
  parseScript,
  resolveTargetTime,
  scriptStatus,
  sectionAt,
  sectionWords,
  validateTarget,
} from "./script.js";
import { tl } from "./remap.fixture.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__", "script");
const read = (f: string) => readFileSync(path.join(dir, f), "utf8");
const json = (f: string) => JSON.parse(read(f));
const timeline = Timeline.parse(json("timeline.json"));
const HASH_A = "a".repeat(40);

function ok(file: string, opts: Parameters<typeof parseScript>[1] = { timeline }) {
  const res = parseScript(read(file), opts);
  if (!res.ok) throw new Error(`${file}: ${res.errors.join("; ")}`);
  return res;
}

describe("parseScript — fixtures", () => {
  it("prewritten: valid, ranges kept, original embedded, unknown superseded decision is only a warning", () => {
    const { script, warnings } = ok("prewritten.script.json");
    expect(script.source).toBe("prewritten");
    expect(script.sections.map((s) => s.id)).toEqual(["s-hook", "s-problem", "s-aside", "s-solution", "s-cta"]);
    expect(script.sections.find((s) => s.id === "s-problem")!.ranges).toEqual([{ start: 6.4, end: 20 }, { start: 30, end: 34 }]);
    expect(script.original?.sections.map((s) => s.id)).toEqual(["s-hook", "s-aside", "s-problem"]);
    expect(warnings).toContain('decision "d-001" supersedes "d-000", which is not in this version');
    expect(warnings.some((w) => w.includes("overlap"))).toBe(false);
  });

  it("prewritten: already in video order; the omitted section stays where it was written", () => {
    const { warnings } = ok("prewritten.script.json");
    expect(warnings).not.toContain("sections reordered to their order in the video");
  });

  it("inferred: ranges derived from beats with the timeline (warning), unmatched beats unplaced", () => {
    const { script, warnings } = ok("inferred.script.json");
    const ranges = Object.fromEntries(script.sections.map((s) => [s.id, s.ranges]));
    expect(ranges["s-hook"]).toEqual([{ start: 0, end: 6.4 }]);
    expect(ranges["s-problem"]).toEqual([{ start: 6.4, end: 20 }, { start: 30, end: 34 }]);
    expect(ranges["s-outro"]).toEqual([]);
    expect(warnings).toContain('section "s-hook": ranges derived from beats (HOOK)');
    expect(warnings.some((w) => w.includes('"s-outro"') && w.includes("not placed"))).toBe(true);
  });

  it("inferred without a timeline: nothing derivable, every section unplaced", () => {
    const { script } = ok("inferred.script.json", {});
    expect(script.sections.every((s) => s.ranges!.length === 0)).toBe(true);
  });

  it("multi-range: ranges sorted, sections in video order", () => {
    const { script, warnings } = ok("multi-range.script.json");
    expect(script.sections.map((s) => s.id)).toEqual(["s-rest", "s-problem"]);
    expect(warnings).toContain("sections reordered to their order in the video");
    expect(script.sections[1].ranges).toEqual([{ start: 6.4, end: 20 }, { start: 30, end: 34 }]);
    expect(warnings.some((w) => w.includes("overlap"))).toBe(false);
  });

  it("omitted section: no ranges, no transcript, no time", () => {
    const { script } = ok("omitted.script.json");
    const aside = script.sections.find((s) => s.id === "s-aside")!;
    expect(aside.omitted).toBe(true);
    expect(sectionWords(script, timeline).get("s-aside")).toEqual([]);
    expect(resolveTargetTime(script, { kind: "section", id: "s-aside" })).toBeNull();
    expect(resolveTargetTime(script, { kind: "decision", id: "d-aside" })).toBeNull();
    expect(validateTarget(script, { kind: "transcript", id: "s-aside", quote: "x" })).toMatch(/not in this cut/);
    expect(validateTarget(script, { kind: "section", id: "s-aside" })).toBeNull();
  });

  it("omitted with ranges: warning, ranges ignored by the helpers", () => {
    const raw = json("omitted.script.json");
    raw.sections[1].ranges = [{ start: 1, end: 2 }];
    const res = parseScript(raw, { timeline });
    expect(res.ok && res.warnings).toContain('section "s-aside" is omitted but has ranges; its ranges are ignored');
    if (res.ok) expect(resolveTargetTime(res.script, { kind: "section", id: "s-aside" })).toBeNull();
  });

  it("stale: valid document whose hash differs from the video", () => {
    const { script } = ok("stale.script.json");
    expect(scriptStatus(script, { hash: HASH_A, duration: 40 })).toBe("stale");
  });

  it("overlap: warning, and the overlapped words go to the first section", () => {
    const { script, warnings } = ok("overlap.script.json");
    expect(warnings).toContain('sections "s-a" and "s-b" overlap at 10.00–12.00s; words there belong to "s-a"');
    const words = sectionWords(script, timeline);
    const inA = words.get("s-a")!.flatMap((r) => r.words);
    const inB = words.get("s-b")!.flatMap((r) => r.words);
    expect(inA.some((w) => w.start >= 10 && w.start < 12)).toBe(true);
    expect(inB.some((w) => (w.start + w.end!) / 2 < 12)).toBe(false);
    expect(new Set([...inA, ...inB].map((w) => w.id)).size).toBe(inA.length + inB.length);
  });

  it("invalid: duplicate ids, bad id, unknown section reference", () => {
    const res = parseScript(read("invalid.script.json"));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    const all = res.errors.join("\n");
    expect(all).toMatch(/duplicate id "s-hook"/);
    expect(all).toMatch(/sections\.2\.id: id must match/);
    expect(all).toMatch(/guidelines\.0\.section: unknown section "s-missing"/);
  });

  it("xss strings are accepted verbatim as plain text (renderers must escape)", () => {
    const { script } = ok("xss.script.json");
    expect(script.title).toBe("<script>alert(1)</script>");
    expect(script.sections[0].text).toContain("<iframe");
  });
});

describe("parseScript — limits and rules", () => {
  const minimal = () => ({
    schemaVersion: 1, kind: "frameback.script", scriptId: "x", version: 1, source: "prewritten",
    video: { file: "v.mp4" }, title: "T", sections: [{ id: "s-1", title: "One", ranges: [{ start: 0, end: 1 }] }],
  });

  it("accepts a minimal document (lists default to [], optional fields may be omitted)", () => {
    const res = parseScript(minimal());
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.script.decisions).toEqual([]);
  });

  it("rejects more than 2 MB (string, bytes and object input)", () => {
    const big = { ...minimal(), summary: "x".repeat(10) , padding: "y".repeat(SCRIPT_LIMITS.maxBytes) };
    const text = JSON.stringify(big);
    for (const input of [text, new TextEncoder().encode(text), big]) {
      const res = parseScript(input);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.errors[0]).toMatch(/limit is 2097152 bytes/);
    }
  });

  it("rejects non-JSON, accepts a UTF-8 BOM", () => {
    expect(parseScript("{nope").ok).toBe(false);
    expect(parseScript("﻿" + JSON.stringify(minimal())).ok).toBe(true);
  });

  it("rejects source auto (reserved) and wrong kind/schemaVersion", () => {
    expect(parseScript({ ...minimal(), source: "auto" }).ok).toBe(false);
    expect(parseScript({ ...minimal(), kind: "other" }).ok).toBe(false);
    expect(parseScript({ ...minimal(), schemaVersion: 2 }).ok).toBe(false);
  });

  it("strings are plain text: line breaks and tabs allowed, other control characters rejected", () => {
    expect(parseScript({ ...minimal(), summary: "line 1\nline 2\tend\r\n" }).ok).toBe(true);
    expect(parseScript({ ...minimal(), summary: "bell\u0007" }).ok).toBe(false);
    expect(parseScript({ ...minimal(), title: "x".repeat(SCRIPT_LIMITS.shortText + 1) }).ok).toBe(false);
  });

  it("rejects inverted ranges, non-slug animation kinds and bad hashes; drops unknown fields", () => {
    const m = minimal();
    expect(parseScript({ ...m, sections: [{ id: "s-1", title: "One", ranges: [{ start: 2, end: 1 }] }] }).ok).toBe(false);
    expect(parseScript({ ...m, animations: [{ id: "a-1", kind: "Lower Third", label: "L", start: 0 }] }).ok).toBe(false);
    expect(parseScript({ ...m, video: { file: "v.mp4", hash: "nothex" } }).ok).toBe(false);
    const res = parseScript({ ...m, extra: { html: "<b>" } });
    expect(res.ok && "extra" in res.script).toBe(false);
  });

  it("an open animation kind is accepted", () => {
    expect(parseScript({ ...minimal(), animations: [{ id: "a-1", kind: "confetti", label: "Party", start: 0.5 }] }).ok).toBe(true);
  });

  it("warns about ranges past the video duration", () => {
    const res = parseScript({ ...minimal(), sections: [{ id: "s-1", title: "One", ranges: [{ start: 0, end: 50 }] }] }, { videoDuration: 40 });
    expect(res.ok && res.warnings.some((w) => w.includes("extends past the video"))).toBe(true);
  });
});

describe("scriptStatus", () => {
  const s = (hash: string | null, duration: number | null) => ({ video: { file: "v", hash, duration } });
  it("ok only when hashes match (case-insensitive)", () => {
    expect(scriptStatus(s(HASH_A, 40), { hash: HASH_A, duration: 99 })).toBe("ok");
    expect(scriptStatus(s(HASH_A.toUpperCase(), null), { hash: HASH_A })).toBe("ok");
  });
  it("stale on a different hash, or on a duration drift > 0.5 s when there is no hash to compare", () => {
    expect(scriptStatus(s("b".repeat(40), 40), { hash: HASH_A, duration: 40 })).toBe("stale");
    expect(scriptStatus(s(null, 40), { hash: HASH_A, duration: 41 })).toBe("stale");
    expect(scriptStatus(s(HASH_A, 40), { hash: null, duration: 40.6 })).toBe("stale");
  });
  it("unverified without hash and duration, or when only durations agree", () => {
    expect(scriptStatus(s(null, null), { hash: HASH_A, duration: 40 })).toBe("unverified");
    expect(scriptStatus(s(null, 40), { hash: null, duration: 40.4 })).toBe("unverified");
    expect(scriptStatus(s(HASH_A, 40), {})).toBe("unverified");
  });
});

describe("sectionWords", () => {
  it("assigns words by center, per range in time order", () => {
    const { script } = ok("prewritten.script.json");
    const runs = sectionWords(script, timeline).get("s-problem")!;
    expect(runs.map((r) => r.range)).toEqual([{ start: 6.4, end: 20 }, { start: 30, end: 34 }]);
    expect(runs[0].words[0].label).toBe("The");
    expect(runs[1].words.map((w) => w.label).join(" ")).toMatch(/^The agent/);
    expect(runs.every((r) => r.words.every((w) => (w.start + w.end!) / 2 >= r.range.start && (w.start + w.end!) / 2 < r.range.end))).toBe(true);
  });
  it("every word lands in at most one section; every section id is a key", () => {
    const { script } = ok("prewritten.script.json");
    const map = sectionWords(script, timeline);
    expect([...map.keys()].sort()).toEqual(script.sections.map((s) => s.id).sort());
    const all = [...map.values()].flat().flatMap((r) => r.words.map((w) => w.id));
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBe(timeline.tracks.find((t) => t.id === "words")!.items.length);
  });
  it("without a words track the runs are empty", () => {
    const { script } = ok("prewritten.script.json");
    const noWords = { ...timeline, tracks: timeline.tracks.filter((t) => t.id !== "words") };
    expect(sectionWords(script, noWords).get("s-hook")).toEqual([{ range: { start: 0, end: 6.4 }, words: [] }]);
    expect(sectionWords(script, null).get("s-hook")![0].words).toEqual([]);
  });
  it("sectionAt returns the first section containing t", () => {
    const { script } = ok("overlap.script.json");
    expect(sectionAt(script, 11)).toBe("s-a");
    expect(sectionAt(script, 12)).toBe("s-b");
    expect(sectionAt(script, 40)).toBeNull();
  });
});

describe("deriveRangesFromBeats", () => {
  it("unions the cuts of the given beats, merging contiguous ones", () => {
    expect(deriveRangesFromBeats(["PROBLEM"], timeline)).toEqual([{ start: 6.4, end: 20 }, { start: 30, end: 34 }]);
    expect(deriveRangesFromBeats(["HOOK", "PROBLEM"], timeline)).toEqual([{ start: 0, end: 20 }, { start: 30, end: 34 }]);
    expect(deriveRangesFromBeats(["NOPE"], timeline)).toEqual([]);
    expect(deriveRangesFromBeats(["HOOK"], null)).toEqual([]);
  });
});

describe("deriveAutoScript", () => {
  it("builds one section per run of consecutive cuts with the same beat, plus motion/broll animations", () => {
    const auto = deriveAutoScript(timeline)!;
    expect(Script.safeParse(auto).success).toBe(true);
    expect(auto.source).toBe("auto");
    expect(auto.sections.map((s) => [s.id, s.title])).toEqual([
      ["auto-1", "HOOK"], ["auto-2", "PROBLEM"], ["auto-3", "SOLUTION"], ["auto-4", "PROBLEM"], ["auto-5", "CTA"],
    ]);
    expect(auto.sections[1].ranges).toEqual([{ start: 6.4, end: 20 }]);
    expect(auto.animations.map((a) => [a.id, a.kind, a.section, a.start, a.end])).toEqual([
      ["auto-a1", "punch", "auto-2", 8, 10],
      ["auto-a2", "broll", "auto-3", 22, 25],
    ]);
    // a sidecar can never claim to be the auto-script
    expect(parseScript(auto).ok).toBe(false);
  });
  it("without beats: blocks of ~60 s of cuts", () => {
    const t = tl([["a", 0, 40], ["a", 40, 80], ["b", 0, 30], ["b", 30, 50]]); // 40 + 40 | 30 + 20
    const auto = deriveAutoScript(t)!;
    expect(auto.sections.map((s) => [s.title, s.ranges])).toEqual([
      ["Part 1", [{ start: 0, end: 80 }]],
      ["Part 2", [{ start: 80, end: 130 }]],
    ]);
  });
  it("words only: a single Transcript section; nothing usable: null", () => {
    const wordsOnly: Timeline = { schemaVersion: 1, duration: 12, tracks: [timeline.tracks.find((t) => t.id === "words")!] };
    const auto = deriveAutoScript(wordsOnly)!;
    expect(auto.sections).toHaveLength(1);
    expect(auto.sections[0]).toMatchObject({ id: "auto-1", title: "Transcript" });
    expect(auto.sections[0].ranges![0].start).toBe(0);
    expect(deriveAutoScript({ schemaVersion: 1, tracks: [] })).toBeNull();
    expect(deriveAutoScript(null)).toBeNull();
  });
});

describe("resolveTargetTime / validateTarget", () => {
  const { script } = ok("prewritten.script.json");
  const t = (target: ScriptTarget, opts?: Parameters<typeof resolveTargetTime>[2]) => resolveTargetTime(script, target, opts);

  it("derives time from the object", () => {
    expect(t({ kind: "section", id: "s-problem" })).toEqual({ start: 6.4, end: 20 });
    expect(t({ kind: "animation", id: "a-lt-1" })).toEqual({ start: 1.2, end: 4.8 });
    expect(t({ kind: "animation", id: "a-end" })).toEqual({ start: 37, end: null });
    expect(t({ kind: "text", id: "s-hook", field: "text", quote: "costs you a day", offsets: { start: 19, end: 34 } })).toEqual({ start: 0, end: 6.4 });
    expect(t({ kind: "guideline", id: "g-hook-face" })).toEqual({ start: 0, end: 6.4 });
    expect(t({ kind: "direction", id: "r-2" })).toEqual({ start: 20, end: 30 });
    expect(t({ kind: "decision", id: "d-003" })).toEqual({ start: 20, end: 30 });
  });
  it("no time for global items, missing objects", () => {
    expect(t({ kind: "decision", id: "d-002" })).toBeNull();
    expect(t({ kind: "guideline", id: "g-palette" })).toBeNull();
    expect(t({ kind: "section", id: "s-nope" })).toBeNull();
  });
  it("transcript: selection wins, else the quote's words, else the section's first range", () => {
    const target: ScriptTarget = { kind: "transcript", id: "s-problem", quote: "Cannot see, what" };
    expect(t(target, { selection: { start: 9, end: 10 } })).toEqual({ start: 9, end: 10 });
    const hit = t(target, { timeline })!;
    const words = timeline.tracks.find((x) => x.id === "words")!.items;
    const cannot = words.find((w) => w.label === "cannot" && w.start < 20)!;
    expect(hit.start).toBe(cannot.start);
    expect(hit.end).toBeGreaterThan(hit.start);
    expect(t({ ...target, quote: "not said anywhere" }, { timeline })).toEqual({ start: 6.4, end: 20 });
  });
  it("validateTarget checks existence, fields and offsets", () => {
    expect(validateTarget(script, { kind: "decision", id: "d-001" })).toBeNull();
    expect(validateTarget(script, { kind: "decision", id: "d-999" })).toMatch(/does not exist/);
    expect(validateTarget(script, { kind: "animation", id: "s-hook" })).toMatch(/does not exist/);
    expect(validateTarget(script, { kind: "text", id: "s-hook", field: "text", quote: "x", offsets: { start: 0, end: 999 } })).toMatch(/outside/);
    expect(validateTarget(script, { kind: "text", id: "s-cta", field: "purpose", quote: "x" })).toMatch(/has no purpose/);
    expect(findTarget(script, { kind: "transcript", id: "s-hook" })?.kind).toBe("section");
  });
});

describe("schema: Anchor.target, Comment, Review.script", () => {
  it("a v0.1 comment without target stays valid", () => {
    const c = Comment.parse(json("comment-v0.1.json"));
    expect(c.anchor.target).toBeUndefined();
    expect(c.anchor.time).toEqual({ start: 12.48, end: 15.2 });
  });
  it("a comment anchored only to a script target (no time) is valid", () => {
    const c = Comment.parse(json("comment-target.json"));
    expect(c.anchor.time).toBeUndefined();
    expect(c.anchor.target?.kind).toBe("decision");
  });
  it("a comment with a proposal and its acceptance is valid (reserved fields)", () => {
    const c = Comment.parse(json("comment-proposal.json"));
    expect(c.agent.proposal?.after).toMatch(/burns a full day/);
    expect(c.human.acceptedProposal?.revision).toBe(1);
  });
  it("an anchor without time nor target fails", () => {
    expect(Anchor.safeParse({}).success).toBe(false);
    expect(Anchor.safeParse({ transcript: "x" }).success).toBe(false);
    expect(Anchor.safeParse({ target: null }).success).toBe(false);
  });
  it("region and frame require time", () => {
    const target = { kind: "section", id: "s-hook" };
    expect(Anchor.safeParse({ target }).success).toBe(true);
    expect(Anchor.safeParse({ target, region: { shape: "point", x: 0.5, y: 0.5 } }).success).toBe(false);
    expect(Anchor.safeParse({ target, frame: 3 }).success).toBe(false);
  });
  it("target shape rules per kind", () => {
    const ok = (target: unknown) => Anchor.safeParse({ time: { start: 0 }, target }).success;
    expect(ok({ kind: "text", id: "s-hook", field: "text", quote: "q", offsets: { start: 0, end: 1 } })).toBe(true);
    expect(ok({ kind: "text", id: "s-hook", quote: "q" })).toBe(false); // field required
    expect(ok({ kind: "text", id: "s-hook", field: "text" })).toBe(false); // quote required
    expect(ok({ kind: "transcript", id: "s-hook" })).toBe(false); // quote required
    expect(ok({ kind: "section", id: "s-hook", quote: "q" })).toBe(false);
    expect(ok({ kind: "section", id: "s-hook", offsets: { start: 0, end: 1 } })).toBe(false);
    expect(ok({ kind: "text", id: "s-hook", field: "text", quote: "q", offsets: { start: 2, end: 2 } })).toBe(false);
    expect(ok({ kind: "transcript", id: "s-hook", quote: "x".repeat(SCRIPT_LIMITS.quote + 1) })).toBe(false);
    expect(ok({ kind: "section", id: "Not An Id" })).toBe(false);
    expect(ok({ kind: "chapter", id: "s-hook" })).toBe(false);
  });
  it("carriedFrom.remap.method accepts target", () => {
    const c = json("comment-v0.1.json");
    c.carriedFrom.remap.method = "target";
    expect(Comment.safeParse(c).success).toBe(true);
  });
  it("Review.script is optional and validated", () => {
    const base = {
      schemaVersion: 1, id: "final_v2", video: { file: "../../final_v2.mp4" }, state: "reviewing", round: 1,
      createdAt: "2026-11-22T00:00:00.000Z", updatedAt: "2026-11-22T00:00:00.000Z",
    };
    expect(Review.safeParse(base).success).toBe(true);
    expect(Review.safeParse({ ...base, script: null }).success).toBe(true);
    const script = { file: "script.json", sourceFile: "../../final_v2.script.json", sourceMtime: null, status: "stale", warnings: ["x"], scriptId: "demo-video", version: 2 };
    expect(Review.parse({ ...base, script }).script?.status).toBe("stale");
    expect(Review.safeParse({ ...base, script: { ...script, status: "broken" } }).success).toBe(false);
  });
});

describe("carry of a script-only anchor without a new script", () => {
  it("remapAnchor leaves an anchor without time untouched", async () => {
    const { remapAnchor } = await import("./remap.js");
    const anchor = Anchor.parse({ target: { kind: "decision", id: "d-002", scriptVersion: 2 } });
    const res = remapAnchor(timeline, timeline, anchor, 24);
    expect(res.anchor).toEqual(anchor);
    expect(res.from).toBeUndefined();
    expect(res.remap).toEqual({ method: "identity", status: "exact" });
  });

  it("a transcript target is remapped through source and re-pointed to the section holding the new time", async () => {
    const { remapAnchor } = await import("./remap.js");
    const v2 = Script.parse({
      ...JSON.parse(readFileSync(path.join(dir, "prewritten.script.json"), "utf8")),
      video: { file: "x.mp4", duration: 40, hash: null },
    });
    const anchor = Anchor.parse({
      time: { start: 1, end: 2 },
      target: { kind: "transcript", id: "s-solution", quote: "hello there", scriptVersion: 1 },
    });
    const res = remapAnchor(timeline, timeline, anchor, 24, v2);
    expect(res.anchor.target).toMatchObject({ kind: "transcript", id: "s-hook", scriptVersion: 2 });
    expect(res.remap.method).toBe("source");
  });
});
