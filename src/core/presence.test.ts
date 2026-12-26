import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as S from "./store.js";
import { cursorPath, readPresence, writeCursorFile, type CursorFile } from "./presence.js";
import { watchReview } from "../cli/watch.js";

let tmp: string;
let dir: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-presence-"));
  const video = path.join(tmp, "hello_v1.mp4");
  await fs.writeFile(video, "x");
  ({ dir } = await S.openReview(video));
});
afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

const nc = (body: string) => ({ anchor: { time: { start: 1 } }, category: "cut" as const, body });
const LATER = () => Date.now() + 5 * 60_000; // every human event is "a while ago"

/** Write a cursor file and set its mtime (the freshness clock). */
async function cursor(name: string, data: CursorFile, mtimeMs: number) {
  await writeCursorFile(dir, name, data);
  await fs.utimes(cursorPath(dir, name), mtimeMs / 1000, mtimeMs / 1000);
}
const beat = (seq: number, extra: Partial<CursorFile> = {}): CursorFile => ({ seq, kind: "watch", heartbeatAt: new Date().toISOString(), ttlMs: 20_000, ...extra });

describe("readPresence (BL-077)", () => {
  it("no watcher: nobody listening, and comments left unread warn after a while", async () => {
    await S.createComment(dir, nc("a"));
    const fresh = await readPresence(dir);
    expect(fresh).toMatchObject({ status: "none", listeners: [], readSeq: null, unread: { count: 1, includesSubmit: false }, attention: null });
    expect(fresh.lastHuman).toMatchObject({ seq: 2, type: "comment.created" });
    expect(await readPresence(dir, { now: LATER() })).toMatchObject({ status: "none", attention: "unread_comments" });
  });

  it("BL-158: closing a message of the agent, or opening it again, is not unread work; a reply and verifying a comment are", async () => {
    const c = await S.createComment(dir, nc("a"));
    const m = await S.openAgentComment(dir, "Which one?", { asks: true });
    const now = LATER();
    await cursor("watch", beat(await S.lastSeq(dir), { stoppedAt: new Date().toISOString() }), now - 100_000);
    const read = async () => { const r = await readPresence(dir, { now }); return [r.unread.count, r.attention]; };
    await S.setHumanStatus(dir, m.id, "resolved_by_human");
    await S.setHumanStatus(dir, m.id, "open");
    expect(await read()).toEqual([0, null]);
    expect((await S.readEvents(dir, 0)).filter((e) => e.type === "comment.human_status")).toHaveLength(2); // still told to who listens
    await S.setHumanStatus(dir, c.id, "resolved_by_human");
    expect(await read()).toEqual([1, "unread_comments"]);
    await S.addThreadMessage(dir, m.id, "human", "B");
    await S.setHumanStatus(dir, m.id, "reopened");
    expect(await read()).toEqual([3, "unread_comments"]);
  });

  it("checkboxes and volumes of a live version are not unread work, and watch still tells them", async () => {
    await S.declareOptions(dir, { music: true });
    await S.declareVolumes(dir, ["music"]);
    const now = LATER();
    await cursor("watch", beat(await S.lastSeq(dir), { stoppedAt: new Date().toISOString() }), now - 100_000);
    await S.setOption(dir, "music", false);
    await S.setVolume(dir, "music", -6);
    expect(await readPresence(dir, { now })).toMatchObject({ unread: { count: 0, oldestAt: null }, attention: null });
    await S.createComment(dir, nc("a"));
    expect(await readPresence(dir, { now })).toMatchObject({ unread: { count: 1 }, attention: "unread_comments" });

    const controller = new AbortController();
    const lines: string[] = [];
    const done = watchReview({ target: dir, format: "json", cursor: "other", since: 0, heartbeatMs: 100, signal: controller.signal, write: async (l) => void lines.push(l), log: () => {} });
    const deadline = Date.now() + 5_000;
    while (!lines.join("").includes("comment.created") && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    controller.abort();
    await done;
    expect(lines.join("")).toContain("review.options_changed");
    expect(lines.join("")).toContain("review.volumes_changed");
  });

  it("watcher running: listening and read up to the last human event", async () => {
    await S.createComment(dir, nc("a"));
    const now = LATER();
    await cursor("watch", beat(2), now - 3_000);
    const p = await readPresence(dir, { now });
    expect(p).toMatchObject({ status: "listening", readSeq: 2, unread: { count: 0 }, attention: null });
    expect(p.listeners).toEqual([expect.objectContaining({ name: "watch", kind: "watch", seq: 2, alive: true, stoppedAt: null })]);
    // a live watcher stuck behind for a while is still a warning
    await S.submitReview(dir);
    expect(await readPresence(dir, { now })).toMatchObject({ status: "listening", attention: "unread_submit", unread: { count: 1, includesSubmit: true } });
  });

  it("watcher stopped behind the submit: nobody listening, the submit is unread", async () => {
    await S.createComment(dir, nc("a"));
    const now = LATER();
    await cursor("watch", beat(2, { stoppedAt: new Date().toISOString() }), now - 60_000);
    await S.submitReview(dir);
    const p = await readPresence(dir, { now });
    expect(p).toMatchObject({ status: "none", readSeq: 2, unread: { count: 1, includesSubmit: true }, attention: "unread_submit" });
    expect(p.listeners[0]).toMatchObject({ alive: false, stoppedAt: expect.any(String) });
  });

  it("BL-141: an agent that moved the review has read the submit, also without a watcher", async () => {
    await S.createComment(dir, nc("a"));
    await S.submitReview(dir);
    const now = LATER();
    expect((await readPresence(dir, { now })).attention).toBe("unread_submit");
    await S.setReviewState(dir, "processing");
    expect(await readPresence(dir, { now })).toMatchObject({ attention: null, unread: { count: 0, includesSubmit: false } });
    await S.addThreadMessage(dir, "c-0001", "human", "One more thing");
    expect((await readPresence(dir, { now })).attention).toBe("unread_comments");
  });

  it("a heartbeat older than its ttl means the watcher is gone (killed)", async () => {
    const now = LATER();
    await cursor("watch", beat(1), now - 25_000);
    expect(await readPresence(dir, { now })).toMatchObject({ status: "none", listeners: [{ alive: false }] });
  });

  it("submit read by a listener that stopped, and no agent action: warns; any agent event clears it", async () => {
    await S.createComment(dir, nc("a"));
    await S.submitReview(dir);
    const now = LATER();
    await cursor("watch", beat(3, { stoppedAt: new Date().toISOString() }), now - 60_000);
    expect(await readPresence(dir, { now })).toMatchObject({ status: "none", readSeq: 3, unread: { count: 0 }, attention: "submit_not_acted" });
    await S.setReviewState(dir, "processing");
    expect((await readPresence(dir, { now })).attention).toBeNull();
  });

  it("old watcher (0.1.2, {seq} only): liveness unknown while caught up; gone once it leaves events unread", async () => {
    await S.createComment(dir, nc("a"));
    await fs.mkdir(path.join(dir, ".cursors"), { recursive: true });
    await fs.writeFile(cursorPath(dir, "watch"), JSON.stringify({ seq: 2 }) + "\n");
    const now = LATER();
    expect(await readPresence(dir, { now })).toMatchObject({ status: "unknown", readSeq: 2, listeners: [{ kind: "unknown", alive: null }], attention: null });
    await S.createComment(dir, nc("b"));
    expect(await readPresence(dir)).toMatchObject({ status: "unknown", unread: { count: 1 }, attention: null }); // just written
    expect(await readPresence(dir, { now })).toMatchObject({ status: "none", listeners: [{ alive: false }], attention: "unread_comments" });
  });

  it("several consumers: the live one counts; tmp files and junk are ignored", async () => {
    await S.createComment(dir, nc("a"));
    const now = LATER();
    await cursor("watch", beat(1, { stoppedAt: new Date().toISOString() }), now - 60_000);
    await cursor("mcp", { seq: 2, kind: "mcp", heartbeatAt: new Date().toISOString(), ttlMs: 120_000 }, now - 90_000);
    await fs.writeFile(path.join(dir, ".cursors", "x.json.123.tmp"), "{");
    await fs.writeFile(path.join(dir, ".cursors", "bad.json"), "not json");
    const p = await readPresence(dir, { now });
    expect(p).toMatchObject({ status: "listening", readSeq: 2 });
    expect(p.listeners.map((l) => [l.name, l.alive])).toEqual([["mcp", true], ["watch", false]]);
  });
});

describe("watch heartbeat (BL-077)", () => {
  it("rewrites the cursor file while idle and marks it stopped on abort", async () => {
    await S.createComment(dir, nc("a"));
    const controller = new AbortController();
    const lines: string[] = [];
    const done = watchReview({ target: dir, format: "json", heartbeatMs: 100, signal: controller.signal, write: async (l) => void lines.push(l), log: () => {} });
    const file = cursorPath(dir, "watch");
    const deadline = Date.now() + 5_000;
    while (lines.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    const first = JSON.parse(await fs.readFile(file, "utf8")) as CursorFile;
    await new Promise((r) => setTimeout(r, 500));
    const second = JSON.parse(await fs.readFile(file, "utf8")) as CursorFile;
    expect(second).toMatchObject({ seq: 2, kind: "watch" });
    expect(second.stoppedAt).toBeUndefined();
    expect(Date.parse(second.heartbeatAt!)).toBeGreaterThan(Date.parse(first.heartbeatAt!)); // no events, still beating
    expect((await readPresence(dir)).status).toBe("listening");
    controller.abort();
    await done;
    expect(JSON.parse(await fs.readFile(file, "utf8"))).toMatchObject({ seq: 2, stoppedAt: expect.any(String) });
    expect((await readPresence(dir)).status).toBe("none");
  });
});
