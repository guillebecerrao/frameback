/** BL-080: general comments about the whole video (`anchor.scope: "video"`, PROTOCOL §3.1). */
import { beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as S from "./store.js";
import { exportReview, renderComment } from "./export.js";
import { Anchor, NewComment } from "./schema.js";
import { tl } from "./remap.fixture.js";
import { formatCommentRow, formatEventText } from "../cli/format.js";

let tmp: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-general-"));
});
const mk = async (name: string) => {
  const f = path.join(tmp, name);
  await fs.writeFile(f, "x");
  return f;
};
const general = (body: string) => ({ anchor: { scope: "video" as const }, category: "pacing" as const, body });

describe("schema", () => {
  it("accepts scope video alone; an empty anchor still fails", () => {
    expect(Anchor.safeParse({ scope: "video" }).success).toBe(true);
    const empty = Anchor.safeParse({});
    expect(empty.success).toBe(false);
    expect(JSON.stringify(empty.error!.issues)).toContain("anchor needs time, target or scope");
    expect(Anchor.safeParse({ scope: "section" }).success).toBe(false);
  });

  it("rejects anything else next to scope video", () => {
    const extras: Record<string, unknown> = {
      time: { start: 1 },
      frame: 3,
      region: { shape: "point", x: 0.5, y: 0.5 },
      entity: { track: "cuts", id: "range:1", type: "range" },
      source: { name: "cam", time: 1 },
      transcript: "hello",
      target: { kind: "section", id: "s-hook" },
    };
    for (const [k, v] of Object.entries(extras)) {
      const r = Anchor.safeParse({ scope: "video", [k]: v });
      expect(r.success, k).toBe(false);
      expect(r.error!.issues.some((i) => i.path[0] === k && /not allowed with scope "video"/.test(i.message)), k).toBe(true);
    }
  });

  it("old anchors (no scope) parse as before", () => {
    expect(NewComment.parse({ anchor: { time: { start: 2 } }, category: "cut", body: "b" }).anchor.scope).toBeUndefined();
    expect(Anchor.safeParse({ target: { kind: "decision", id: "d-1" } }).success).toBe(true);
  });
});

describe("store", () => {
  it("creates a general comment, emits scope in the event, lists it first and counts it on submit", async () => {
    const { dir } = await S.openReview(await mk("g_v1.mp4"));
    await S.createComment(dir, { anchor: { time: { start: 0.5 } }, category: "cut", body: "timed" });
    await S.createComment(dir, { anchor: { target: { kind: "decision", id: "d-1" } }, category: "other", body: "script only" });
    const g = await S.createComment(dir, general("pace drags overall"));
    expect(g.anchor).toEqual({ scope: "video" });
    expect(g.snapshot).toBeNull();

    expect((await S.listComments(dir)).map((c) => c.body)).toEqual(["pace drags overall", "timed", "script only"]);

    const events = await S.readEvents(dir);
    const created = events.filter((e) => e.type === "comment.created");
    expect(created.find((e) => e.commentId === g.id)!.data).toMatchObject({ scope: "video", target: null, region: null });
    expect(created.find((e) => e.commentId === g.id)!.data!.time).toBeUndefined();
    expect(created.find((e) => e.commentId === "c-0001")!.data).toMatchObject({ scope: null });

    await S.submitReview(dir);
    const submitted = (await S.readEvents(dir)).find((e) => e.type === "review.submitted")!;
    expect(submitted.data!.counts).toMatchObject({ total: 3, pending: 3 });
  });

  it("a PATCH can turn a general comment into a timed one; scope plus time is rejected", async () => {
    const { dir } = await S.openReview(await mk("p_v1.mp4"));
    const g = await S.createComment(dir, general("music too loud"));
    await expect(S.updateCommentHuman(dir, g.id, { anchor: { scope: "video", time: { start: 1 } } as any })).rejects.toThrow(/not allowed with scope/);
    const timed = await S.updateCommentHuman(dir, g.id, { anchor: { time: { start: 1 } } });
    expect(timed.anchor).toEqual({ time: { start: 1, end: null } });
    expect(timed.human.revision).toBe(2);
  });

  it("is always carried to the next version with its anchor intact (identity / exact), across a re-cut", async () => {
    const v1 = await mk("c_v1.mp4");
    const d1 = (await S.openReview(v1, { timeline: { timeline: tl([["cam", 0, 40]]), origin: "sidecar" } })).dir;
    await S.createComment(d1, general("too long overall"));
    await S.createComment(d1, general("verified one"));
    await S.setHumanStatus(d1, "c-0002", "verified");
    await S.submitReview(d1);
    await S.updateCommentAgent(d1, "c-0001", { status: "applied", appliedIn: "c_v2" });
    const newTl = tl([["cam", 0, 10]]);
    newTl.tracks[0].items[0].start = 20;
    newTl.tracks[0].items[0].end = 30;
    const v2 = await mk("c_v2.mp4");
    await S.setReviewState(d1, "delivered", { nextVideo: v2 });
    const o2 = await S.openReview(v2, { timeline: { timeline: newTl, origin: "sidecar" } });
    const out = await S.carryComments(d1, o2.dir);
    expect(out).toHaveLength(1);
    expect(out[0].anchor).toEqual({ scope: "video" });
    expect(out[0].carriedFrom).toMatchObject({ id: "c-0001", remap: { method: "identity", status: "exact" } });
    expect(out[0].carriedFrom!.time).toBeUndefined();
    const carried = (await S.readEvents(o2.dir)).find((e) => e.type === "comment.carried")!;
    expect(carried.data).toMatchObject({ scope: "video" });
  });
});

describe("agent-facing text", () => {
  it("watch --text, list and the Markdown export say whole-video", async () => {
    const { dir } = await S.openReview(await mk("t_v1.mp4"));
    const g = await S.createComment(dir, general("tone is too serious"));
    const ev = (await S.readEvents(dir)).find((e) => e.type === "comment.created")!;
    expect(formatEventText(ev, dir)).toBe(`#${ev.seq} comment.created ${g.id} [should/pacing] whole-video "tone is too serious"`);
    expect(formatCommentRow(g, dir)).toMatch(/^c-0001 {2}whole-video {2}should {2}pacing {2}agent=pending/);
    const md = (await renderComment(dir, g)).join("\n");
    expect(md).toContain("### c-0001 · Whole video (general comment) · should · pacing");
    expect(md).toContain("- Scope: whole video (general comment: no time, no script target)");
    expect(await exportReview(dir)).toContain("Whole video (general comment)");
  });
});
