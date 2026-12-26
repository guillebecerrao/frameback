import { describe, expect, it } from "vitest";
import type { ReviewableVideo } from "@core/api";
import { NOT_TAKEN_FLAG_MS, STATUS_TEXT, formatAge, groupByPiece, isFinalRow, isSuperseded, isUnseen, needsYou, notTaken, pieceView, versionStatus } from "./reviewList";

const row = (file: string, piece: string | null): ReviewableVideo => ({
  file,
  name: file.split("/").pop()!,
  dir: file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "",
  size: 1,
  mtime: null,
  version: null,
  piece,
  rid: null,
  review: null,
  missing: false,
  openable: true,
  activityAt: null,
});

describe("groupByPiece (BL-090)", () => {
  it("groups by piece in the declared order, undeclared by id, no piece last; keeps row order", () => {
    const rows = [
      row("edit/x_v2.mp4", null),
      row("entregas/reel-2-consejo/a_b_reel-2-consejo_v02.mp4", "reel-2-consejo"),
      row("entregas/yt/a_b_yt_v03.mp4", "yt"),
      row("entregas/reel-1-hook/a_b_reel-1-hook_v02.mp4", "reel-1-hook"),
      row("entregas/reel-1-hook/anteriores/a_b_reel-1-hook_v01.mp4", "reel-1-hook"),
    ];
    const g = groupByPiece(rows, ["yt", "reel-1-hook"]);
    expect(g.map((x) => x.piece)).toEqual(["yt", "reel-1-hook", "reel-2-consejo", null]);
    expect(g[1].rows.map((r) => r.file)).toEqual(["entregas/reel-1-hook/a_b_reel-1-hook_v02.mp4", "entregas/reel-1-hook/anteriores/a_b_reel-1-hook_v01.mp4"]);
  });
  it("a legacy project without pieces is one group", () => {
    const g = groupByPiece([row("edit/reel_v3.mp4", null), row("reel_v1.mp4", null)]);
    expect(g).toHaveLength(1);
    expect(groupByPiece([])).toEqual([]);
  });
});

// ------------------------------------------------------------ BL-123 / BL-122 ----

type Rev = NonNullable<ReviewableVideo["review"]>;
const rev = (o: Partial<Rev> = {}): Rev => ({ state: "reviewing", round: 1, counts: { total: 0, open: 0, resolved: 0, toVerify: 0, toAnswer: 0, toProcess: 0 }, seenAt: null, firstHumanAt: null, ...o });
const vrow = (file: string, version: number, o: Partial<ReviewableVideo> = {}): ReviewableVideo => ({ ...row(file, "reel"), version, review: rev(), ...o });
const NOW = Date.parse("2026-12-01T12:00:00.000Z");

describe("versionStatus (BL-123): the pointer decides, never the review state", () => {
  it("an approved final that is still `reviewing` reads Final ✓", () => {
    const r = vrow("entregas/reel/a_b_reel_v03.mp4", 3, { isFinal: true, review: rev({ state: "reviewing", isFinal: true }) });
    expect(versionStatus(r)).toBe("final");
    expect(STATUS_TEXT[versionStatus(r)]).toBe("Final ✓");
  });
  it("older servers: review.isFinal alone is enough; a row without a review can be final too", () => {
    expect(isFinalRow(vrow("x_v1.mp4", 1, { review: rev({ isFinal: true }) }))).toBe(true);
    expect(versionStatus(vrow("x_v1.mp4", 1, { review: null, isFinal: true }))).toBe("final");
  });
  it("otherwise the review state, a missing video, or not reviewed yet", () => {
    expect(versionStatus(vrow("x_v1.mp4", 1))).toBe("reviewing");
    expect(versionStatus(vrow("x_v1.mp4", 1, { missing: true }))).toBe("missing");
    expect(versionStatus(vrow("x_v1.mp4", 1, { review: null }))).toBe("unreviewed");
  });
});

describe("isUnseen (BL-123)", () => {
  it("never opened: no seenAt, no human activity, or no review at all", () => {
    expect(isUnseen(vrow("x_v1.mp4", 1))).toBe(true);
    expect(isUnseen(vrow("x_v1.mp4", 1, { review: null }))).toBe(true);
    expect(isUnseen(vrow("x_v1.mp4", 1, { review: rev({ seenAt: "2026-12-01T10:00:00.000Z" }) }))).toBe(false);
    expect(isUnseen(vrow("x_v1.mp4", 1, { review: rev({ firstHumanAt: "2026-12-01T10:00:00.000Z" }) }))).toBe(false);
    expect(isUnseen(vrow("x_v1.mp4", 1, { missing: true }))).toBe(false);
  });
});

describe("needsYou (BL-123)", () => {
  it("verify + answer + Process pending; nothing on a final or a superseded version", () => {
    const counts = { total: 5, open: 4, resolved: 1, toVerify: 2, toAnswer: 1, toProcess: 3 };
    expect(needsYou(vrow("entregas/reel/x_v2.mp4", 2, { review: rev({ counts }) }))).toEqual({ verify: 2, answer: 1, process: true, total: 4 });
    expect(needsYou(vrow("entregas/reel/x_v2.mp4", 2, { isFinal: true, review: rev({ counts }) })).total).toBe(0);
    expect(needsYou(vrow("entregas/reel/anteriores/x_v1.mp4", 1, { review: rev({ counts }) })).total).toBe(0);
    expect(needsYou(vrow("entregas/reel/x_v2.mp4", 2, { review: rev({ counts, state: "submitted" }) })).process).toBe(false);
  });
});

describe("notTaken (BL-122)", () => {
  it("age of a Process review nobody took, flagged after N minutes", () => {
    const at = (min: number) => new Date(NOW - min * 60_000).toISOString();
    const r = (min: number) => vrow("x_v1.mp4", 1, { review: rev({ state: "submitted", agent: { presence: "none", listeners: [], notTakenSince: at(min) } }) });
    expect(notTaken(r(3), NOW)).toMatchObject({ flagged: false, ageMs: 3 * 60_000 });
    expect(notTaken(r(NOT_TAKEN_FLAG_MS / 60_000), NOW)?.flagged).toBe(true);
    expect(notTaken(vrow("x_v1.mp4", 1), NOW)).toBeNull();
  });
  it("formatAge", () => {
    expect(formatAge(20_000)).toBe("< 1 min");
    expect(formatAge(7 * 60_000)).toBe("7 min");
    expect(formatAge(125 * 60_000)).toBe("2 h 05 min");
    expect(formatAge(28 * 3_600_000)).toBe("1 d 4 h");
  });
});

describe("pieceView (BL-123): current on top, archived and delivered folded", () => {
  const v1 = vrow("entregas/reel/anteriores/a_b_reel_v01.mp4", 1, { review: rev({ state: "delivered", seenAt: "2026-11-30T10:00:00.000Z" }) });
  const v2 = vrow("entregas/reel/anteriores/a_b_reel_v02.mp4", 2, { review: rev({ state: "delivered" }) });
  const v3 = vrow("entregas/reel/a_b_reel_v03.mp4", 3, { review: rev({ counts: { total: 2, open: 1, resolved: 1, toVerify: 1, toAnswer: 0, toProcess: 0 }, agent: { presence: "listening", listeners: ["agent-reel"], notTakenSince: null } }) });

  it("picks the newest live version whatever the row order", () => {
    const v = pieceView({ piece: "reel", rows: [v1, v3, v2] }, NOW);
    expect(v.current).toBe(v3);
    expect(v.earlier.map((r) => r.version)).toEqual([2, 1]);
    expect(v.shown).toEqual([v3]);
    expect(v.needsYou).toBe(1);
    expect(v.unseen).toBe(2);
    expect(v.agent).toEqual({ presence: "listening", listeners: ["agent-reel"] });
    expect(v.done).toBe(false);
    expect(isSuperseded(v1) && isSuperseded(v2)).toBe(true);
  });

  it("a piece whose current version is the final is done; an older final is reported apart", () => {
    const final3 = { ...v3, isFinal: true };
    expect(pieceView({ piece: "reel", rows: [v1, final3] }, NOW)).toMatchObject({ done: true, needsYou: 0, finalEarlier: null });
    const final2 = { ...v2, isFinal: true };
    const w = pieceView({ piece: "reel", rows: [v3, final2] }, NOW);
    expect(w.done).toBe(false);
    expect(w.finalEarlier).toBe(final2);
  });

  it("only archived versions: the newest one is on top", () => {
    expect(pieceView({ piece: "reel", rows: [v1, v2] }, NOW).current).toBe(v2);
  });

  it("rows without a piece stay flat", () => {
    const loose = { piece: null, rows: [row("edit/x_v2.mp4", null), row("y.mp4", null)] };
    const v = pieceView(loose, NOW);
    expect(v.current).toBeNull();
    expect(v.shown).toHaveLength(2);
    expect(v.earlier).toEqual([]);
  });

  it("stays fast with 8 pieces and 40 versions", () => {
    const rows: ReviewableVideo[] = [];
    for (let p = 0; p < 8; p++) for (let n = 1; n <= 5; n++) rows.push({ ...vrow(`entregas/reel-${p}/a_b_reel-${p}_v0${n}.mp4`, n), piece: `reel-${p}` });
    const t0 = performance.now();
    for (let i = 0; i < 100; i++) groupByPiece(rows).map((g) => pieceView(g, NOW));
    expect((performance.now() - t0) / 100).toBeLessThan(5);
  });
});
