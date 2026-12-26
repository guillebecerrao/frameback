/** Cross-version review flow: carry / reopen / verify, the state machine and the lock. */
import { beforeEach, describe, expect, it } from "vitest";
import { promises as fs, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import * as S from "./store.js";
import { exportReview } from "./export.js";
import { prepareReview } from "../server/prepare.js";
import { watchReview } from "../cli/watch.js";
import { Script, type Anchor } from "./schema.js";
import { tl } from "./remap.fixture.js";

let tmp: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-flow-"));
});
const mk = async (name: string) => {
  const f = path.join(tmp, name);
  await fs.writeFile(f, "x");
  return f;
};
const nc = (body: string, start = 1) => ({ anchor: { time: { start } }, category: "cut" as const, body });

describe("carry, reopen and verify", () => {
  it("a comment the reviewer reopens on v2 is needs-action again (export, counts, agent status)", async () => {
    const v1 = await mk("r_v1.mp4");
    const { dir: d1 } = await S.openReview(v1);
    await S.createComment(d1, nc("fix"));
    await S.submitReview(d1);
    await S.updateCommentAgent(d1, "c-0001", { status: "applied", appliedIn: "r_v2" });
    const v2 = await mk("r_v2.mp4");
    await S.setReviewState(d1, "delivered", { nextVideo: v2 });

    const p2 = await prepareReview(v2);
    expect(p2.carried).toBe(1);
    await S.setHumanStatus(p2.dir, "c-0001", "reopened");
    await S.submitReview(p2.dir);

    expect((await S.readComment(p2.dir, "c-0001")).agent.status).toBe("pending");
    const counts = await S.countComments(p2.dir);
    expect(counts).toMatchObject({ pending: 1, applied: 0, reopened: 1 });
    const md = await exportReview(p2.dir);
    expect(md).toContain("## Needs action (1)");
    expect(md).not.toContain("## Applied");
  });

  it("verified and resolved comments are not carried again; the rest are", async () => {
    const v1 = await mk("a_v1.mp4");
    const { dir: d1 } = await S.openReview(v1);
    for (const b of ["one", "two", "three"]) await S.createComment(d1, nc(b));
    await S.setHumanStatus(d1, "c-0001", "verified");
    await S.setHumanStatus(d1, "c-0002", "resolved_by_human");
    const p2 = await prepareReview(await mk("a_v2.mp4"));
    expect(p2.carried).toBe(1);
    expect((await S.listComments(p2.dir))[0].body).toBe("three");
  });

  it("carries by nextVideo link, from an unversioned base, and across skipped numbers", async () => {
    const promo = await mk("promo.mp4");
    const { dir } = await S.openReview(promo);
    await S.createComment(dir, nc("x"));
    await S.submitReview(dir);
    const fin = await mk("promo-final.mp4");
    await S.setReviewState(dir, "delivered", { nextVideo: fin });
    expect((await prepareReview(fin)).carried).toBe(1); // explicit link
    expect((await prepareReview(await mk("promo_v2.mp4"))).carried).toBe(1); // base -> _v2

    const s1 = await mk("skip_v1.mp4");
    const { dir: ds } = await S.openReview(s1);
    await S.createComment(ds, nc("y"));
    expect((await prepareReview(await mk("skip_v3.mp4"))).carried).toBe(1); // v1 -> v3
  });

  it("refuses to carry a review into itself", async () => {
    const { dir } = await S.openReview(await mk("self_v1.mp4"));
    await expect(S.carryComments(dir, dir)).rejects.toThrow(/itself/);
  });
});

describe("review state machine", () => {
  it("enforces PROTOCOL §7 unless forced", async () => {
    const v1 = await mk("s_v1.mp4");
    const { dir } = await S.openReview(v1);
    await expect(S.setReviewState(dir, "processing")).rejects.toThrow(/cannot set 'processing'/);
    await expect(S.setReviewState(dir, "delivered")).rejects.toThrow(/cannot set 'delivered'/);
    await S.submitReview(dir);
    await S.setReviewState(dir, "processing");
    await expect(S.setReviewState(dir, "delivered")).rejects.toThrow(/next version/);
    await expect(S.setReviewState(dir, "delivered", { nextVideo: path.join(tmp, "nope.mp4") })).rejects.toThrow(/not found/);
    await S.setReviewState(dir, "delivered", { nextVideo: await mk("s_v2.mp4") });
    await expect(S.reopenReview(dir)).rejects.toThrow(/newer version exists/);
    await S.setReviewState(dir, "closed");
    await expect(S.setReviewState(dir, "processing")).rejects.toThrow(/cannot set/);
    await S.setReviewState(dir, "processing", { force: true });
  });
});

describe("BL-141: the agent gives the review back with nothing to change", () => {
  it("from submitted or processing, with the reason as a message; the round and the approval stay as they were", async () => {
    const { dir } = await S.openReview(await mk("r_v1.mp4"));
    await expect(S.returnReview(dir, "Nothing to change")).rejects.toThrow(/cannot give back/);
    expect(await S.listComments(dir)).toHaveLength(0);
    await S.markApprovedFinal(dir, { at: "2026-12-01T10:00:00.000Z", file: "final/x.mp4" });
    await S.submitReview(dir);
    await expect(S.returnReview(dir, "  ")).rejects.toThrow(/reason/);
    const r = await S.returnReview(dir, "Your note needs no change.");
    expect(r).toMatchObject({ state: "reviewing", round: 1, approvedFinal: { file: "final/x.mp4" } });
    expect((await S.listComments(dir))[0]).toMatchObject({ openedBy: "agent", body: "Your note needs no change.", agent: { status: "applied" } });
    expect((await S.readEvents(dir)).at(-1)).toMatchObject({ type: "review.state", actor: "agent", data: { state: "reviewing", returned: true } });
    await S.submitReview(dir);
    await S.setReviewState(dir, "processing");
    expect((await S.returnReview(dir, "Nothing")).state).toBe("reviewing");
  });
});

describe("lock", () => {
  it("steals an owner-less lock after a short while instead of timing out", async () => {
    const { dir } = await S.openReview(await mk("l_v1.mp4"));
    await fs.mkdir(path.join(dir, ".lock"));
    const t0 = Date.now();
    await S.createComment(dir, nc("after crash"));
    expect(Date.now() - t0).toBeLessThan(6000);
  });
});

describe("watch --exit-on", () => {
  it("ignores a replayed review.submitted from an earlier round", async () => {
    const { dir } = await S.openReview(await mk("w_v1.mp4"));
    await S.submitReview(dir);
    await S.reopenReview(dir);
    const lines: string[] = [];
    const controller = new AbortController();
    const watching = watchReview({
      target: dir, format: "json", exitOn: "review.submitted", signal: controller.signal,
      write: async (l) => void lines.push(l), log: () => {},
    });
    await new Promise((r) => setTimeout(r, 700));
    expect(lines.length).toBeGreaterThan(0); // history is still printed
    let done = false;
    void watching.then(() => (done = true));
    expect(done).toBe(false);
    await S.submitReview(dir);
    const ev = await watching;
    expect(ev?.type).toBe("review.submitted");
    expect(ev!.seq).toBeGreaterThan(3);
  });

  it("exits at once when the review is waiting in 'submitted', and --actor filters echoes", async () => {
    const { dir } = await S.openReview(await mk("x_v1.mp4"));
    await S.createComment(dir, nc("c"));
    await S.updateCommentAgent(dir, "c-0001", { status: "acknowledged" });
    await S.submitReview(dir);
    const lines: string[] = [];
    const ev = await watchReview({
      target: dir, format: "json", exitOn: "review.submitted", actors: ["human", "system"],
      write: async (l) => void lines.push(l), log: () => {},
    });
    expect(ev?.type).toBe("review.submitted");
    expect(lines.map((l) => JSON.parse(l).actor)).not.toContain("agent");
  });

  it("the latest version can be reopened after an agent closed or delivered it by mistake", async () => {
    const { dir } = await S.openReview(await mk("m_v7.mp4"));
    await S.setReviewState(dir, "closed");
    const r = await S.reopenReview(dir);
    expect(r).toMatchObject({ state: "reviewing", round: 2 });
    await S.setReviewState(dir, "delivered", { force: true });
    expect((await S.reopenReview(dir)).state).toBe("reviewing");
  });
});

describe("carry by script target (BL-035)", () => {
  const fx = JSON.parse(
    readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__", "script", "prewritten.script.json"), "utf8"),
  );
  // v1 script: hook 0–6.4, problem 6.4–20 + 30–34, solution 20–30
  const v1Script = Script.parse({ ...fx, version: 1, video: { ...fx.video, hash: null, duration: 40 } });
  // v2: hook moved to 3–9, its text rewritten (quote gone), problem text kept, the d-002 decision removed
  const v2Script = Script.parse({
    ...fx,
    version: 2,
    sections: fx.sections.map((x: { id: string; ranges: unknown[]; text: string | null }) =>
      x.id === "s-hook" ? { ...x, ranges: [{ start: 3, end: 9 }], text: "Rounds are expensive." } : x,
    ),
    decisions: fx.decisions.filter((d: { id: string }) => d.id !== "d-002"),
  });
  const frozen = (script: Script, status: "ok" | "stale" = "ok") => ({ script, status });

  it("moves comments with their section, drops a vanished quote, flags a deleted object, leaves plain comments alone", async () => {
    const v1 = await mk("t_v1.mp4");
    const o1 = await S.openReview(v1, { timeline: { timeline: tl([["cam", 0, 40]]), origin: "sidecar" }, script: frozen(v1Script) });
    const d1 = o1.dir;
    const mkc = async (body: string, anchor: Anchor) => (await S.createComment(d1, { anchor, category: "other", body })).id;
    await mkc("section", { time: { start: 0, end: 6.4 }, target: { kind: "section", id: "s-hook", scriptVersion: 1 } });
    await mkc("kept quote", {
      time: { start: 6.4, end: 20 },
      target: { kind: "text", id: "s-problem", field: "text", quote: "long paragraphs", offsets: { start: 1, end: 16 }, scriptVersion: 1 },
    });
    await mkc("lost quote", {
      time: { start: 0, end: 6.4 },
      target: { kind: "text", id: "s-hook", field: "text", quote: "costs you a day", offsets: { start: 19, end: 34 }, scriptVersion: 1 },
    });
    await mkc("deleted object, no time", { target: { kind: "decision", id: "d-002", scriptVersion: 1 } });
    await mkc("plain", { time: { start: 2 } });
    await S.submitReview(d1);

    const v2 = await mk("t_v2.mp4");
    await S.setReviewState(d1, "delivered", { nextVideo: v2 });
    const o2 = await S.openReview(v2, { timeline: { timeline: tl([["cam", 0, 40]]), origin: "sidecar" }, script: frozen(v2Script) });
    const out = await S.carryComments(d1, o2.dir);
    const by = (b: string) => out.find((c) => c.body === b)!;

    expect(by("section").carriedFrom!.remap).toEqual({ method: "target", status: "exact" });
    expect(by("section").anchor.time).toEqual({ start: 3, end: 9 });
    expect(by("section").anchor.target).toMatchObject({ id: "s-hook", scriptVersion: 2 });
    expect(by("section").carriedFrom!.time).toEqual({ start: 0, end: 6.4 });

    expect(by("kept quote").carriedFrom!.remap).toEqual({ method: "target", status: "exact" });
    expect(by("kept quote").anchor.target!.offsets).toEqual({ start: 58, end: 73 });
    expect(by("kept quote").anchor.target!.scriptVersion).toBe(2);

    expect(by("lost quote").carriedFrom!.remap).toEqual({ method: "target", status: "clamped" });
    expect(by("lost quote").anchor.target!.offsets).toBeUndefined();
    expect(by("lost quote").anchor.time).toEqual({ start: 3, end: 9 });

    expect(by("deleted object, no time").carriedFrom!.remap).toEqual({ method: "target", status: "lost" });
    expect(by("deleted object, no time").anchor.target).toMatchObject({ id: "d-002", missing: true, scriptVersion: 1 });
    expect(by("deleted object, no time").anchor.time).toBeUndefined();

    expect(by("plain").carriedFrom!.remap).toMatchObject({ method: "source", status: "exact" });
    expect(by("plain").anchor.time).toEqual({ start: 2 });
    expect(by("plain").anchor.target).toBeUndefined();
  });

  it("a deleted object with a time falls back to the source remap; a stale script is not used", async () => {
    const v1 = await mk("u_v1.mp4");
    const d1 = (await S.openReview(v1, { timeline: { timeline: tl([["cam", 0, 40]]), origin: "sidecar" }, script: frozen(v1Script) })).dir;
    await S.createComment(d1, { anchor: { time: { start: 5 }, target: { kind: "decision", id: "d-002", scriptVersion: 1 } }, category: "other", body: "gone" });
    await S.createComment(d1, { anchor: { time: { start: 1 }, target: { kind: "section", id: "s-hook", scriptVersion: 1 } }, category: "other", body: "moves" });
    // v2 is cut differently: source seconds 0–10 now play at 20–30
    const newTl = tl([["cam", 0, 10]]);
    newTl.tracks[0].items[0].start = 20;
    newTl.tracks[0].items[0].end = 30;

    const v2 = await mk("u_v2.mp4");
    const o2 = await S.openReview(v2, { timeline: { timeline: newTl, origin: "sidecar" }, script: frozen(v2Script, "stale") });
    const out = await S.carryComments(d1, o2.dir);
    const gone = out.find((c) => c.body === "gone")!;
    expect(gone.carriedFrom!.remap.method).toBe("source");
    expect(gone.anchor.time).toEqual({ start: 25 });
    expect(gone.anchor.target).toMatchObject({ id: "d-002", scriptVersion: 1 });
    // stale script: carried by time, the target is left as it was
    expect(out.find((c) => c.body === "moves")!.anchor.target).toMatchObject({ scriptVersion: 1 });
    expect(out.find((c) => c.body === "moves")!.anchor.time).toEqual({ start: 21 });
  });
});
