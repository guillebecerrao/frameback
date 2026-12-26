// BL-127: answers that land late must never replace newer comments or review state. The real hook, API client and event
// stream run here; only React (its hooks, reduced to what useReview uses), fetch and EventSource are replaced.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cell = vi.hoisted(() => ({ value: undefined as unknown, cleanup: undefined as undefined | (() => void) }));
vi.mock("react", () => ({
  useState: (initial: unknown) => { cell.value = initial; return [initial, (v: unknown) => { cell.value = typeof v === "function" ? (v as (x: unknown) => unknown)(cell.value) : v; }]; },
  useEffect: (fn: () => () => void) => { cell.cleanup = fn(); },
  useCallback: <T,>(fn: T) => fn,
  useRef: (current: unknown) => ({ current }),
}));

import { api } from "../api/client";
import { useReview, type ReviewApi, type ReviewData } from "./useReview";

type C = { id: string; body: string; updatedAt: string; human: { status: string } };
const T = (n: number) => `2026-12-01T10:00:${String(n).padStart(2, "0")}.000Z`;

/** The server: state + event log; every request waits in `pending` until the test answers it. */
let seq: number;
let comments: C[];
let review: { state: string; updatedAt: string; timeline: null; video?: { duration: number } };
interface Pending { url: string; method: string; answer: () => Promise<void>; fail: () => Promise<void> }
let pending: Pending[];
let sent: string[];
let source: { onopen: () => void; onmessage: (m: { data: string }) => void; onerror: () => void };
let store: ReviewApi;

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const tick = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await flush(); };
const copy = <X,>(x: X): X => structuredClone(x);

/** What the server answers is fixed when the request starts; it lands when the test says so. */
function respond(url: string, method: string, body?: string): { data: unknown; seq: number } {
  const p = new URL(url, "http://x").pathname;
  const id = p.split("/")[5];
  if (p.endsWith("/video-status")) return { data: { changed: false }, seq };
  if (method === "GET" && p.endsWith("/comments")) return { data: copy(comments), seq };
  if (method === "GET") return { data: copy({ rid: "r", review, comments, lastSeq: seq, timeline: null, script: null, videoStatus: { changed: false } }), seq };
  if (p.endsWith("/submit")) { seq++; review = { ...review, state: "submitted", updatedAt: T(seq) }; return { data: copy(review), seq }; }
  if (p.endsWith("/video-info")) { review = { ...review, video: { duration: 9 }, updatedAt: T(40) }; return { data: copy(review), seq }; }
  if (method === "POST" && p.endsWith("/comments")) {
    seq++;
    const c = { id: `c-${comments.length + 1}`, body: (JSON.parse(body!) as { comment: { body: string } }).comment.body, updatedAt: T(seq), human: { status: "open" } };
    comments = [...comments, c];
    return { data: copy(c), seq };
  }
  seq++;
  const c = { ...comments.find((x) => x.id === id)!, updatedAt: T(seq) };
  if (method === "DELETE") c.human = { status: "deleted" };
  else if (p.endsWith("/status")) c.human = { status: (JSON.parse(body!) as { status: string }).status };
  else c.body = (JSON.parse(body!) as { body: string }).body;
  comments = method === "DELETE" ? comments.filter((x) => x.id !== id) : comments.map((x) => (x.id === id ? c : x));
  return { data: copy(c), seq };
}

const event = (type: string, n = seq) => source.onmessage({ data: JSON.stringify({ seq: n, type }) });
const take = (match: (p: Pending) => boolean): Pending => {
  const i = pending.findIndex(match);
  if (i < 0) throw new Error(`no such request in flight: ${pending.map((p) => `${p.method} ${p.url}`).join(", ") || "none"}`);
  return pending.splice(i, 1)[0];
};
const bundleReq = () => take((p) => p.method === "GET" && p.url === "/api/reviews/r");
const listReq = () => take((p) => p.method === "GET" && p.url.endsWith("/comments"));
const writeReq = () => take((p) => p.method !== "GET");
const ready = () => cell.value as Extract<ReviewData, { status: "ready" }>;
const bodies = () => ready().comments.map((c) => c.body);
/** a mutation whose answer arrives now */
const now = async <X,>(p: Promise<X>): Promise<X> => { await writeReq().answer(); return p; };
const create = (body: string) => api.createComment("r", { comment: { body } } as never);
/** answer everything still asked for, until the page asks for nothing more */
const settle = async () => {
  for (let i = 0; i < 12; i++) {
    await tick(700);
    while (pending.length) await pending.shift()!.answer();
  }
};

beforeEach(async () => {
  vi.useFakeTimers();
  seq = 5;
  comments = [];
  review = { state: "reviewing", updatedAt: T(5), timeline: null };
  pending = [];
  sent = [];
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("EventSource", class { constructor() { source = this as never; } close() {} });
  vi.stubGlobal("fetch", (url: string, init: { method: string; body?: string }) => {
    const r = respond(url, init.method, init.body);
    if (!url.endsWith("/video-status")) sent.push(`${init.method} ${url}`);
    return new Promise((resolve, reject) => {
      const done = { url, method: init.method };
      const res = new Response(JSON.stringify(r.data), { headers: { "X-Frameback-Seq": String(r.seq) } });
      if (url.endsWith("/video-status")) return resolve(res);
      pending.push({ ...done, answer: async () => { resolve(res); await tick(0); }, fail: async () => { reject(new Error("offline")); await tick(0); } });
    });
  });
  store = useReview("r");
  await bundleReq().answer();
  source.onopen();
});
afterEach(() => { cell.cleanup?.(); vi.useRealTimers(); vi.unstubAllGlobals(); });

/** reopening a final: an event of the review, and the bundle it asks for, still in flight */
async function reopened(): Promise<Pending> {
  seq++;
  event("review.final_reopened");
  await tick(80);
  return bundleReq();
}

describe("useReview: answers out of order", () => {
  it("a bundle asked for before a comment lands after the comment's own refetch: the comment stays", async () => {
    const stale = await reopened();
    store.applyComment(await now(create("new")));
    event("comment.created");
    await tick(80);
    await listReq().answer();
    await stale.answer();
    expect(bodies()).toEqual(["new"]);
    await settle();
    expect(bodies()).toEqual(["new"]);
  });

  it("…or before it: the comment never leaves the screen", async () => {
    const stale = await reopened();
    store.applyComment(await now(create("new")));
    await stale.answer();
    expect(bodies()).toEqual(["new"]);
    event("comment.created");
    await tick(80);
    await listReq().answer();
    expect(bodies()).toEqual(["new"]);
  });

  it("two comment lists cross: the older one is dropped, in both orders", async () => {
    seq++; comments = [{ id: "c-1", body: "one", updatedAt: T(6), human: { status: "open" } }];
    event("comment.created");
    await tick(80);
    const first = listReq();
    seq++; comments = [...comments, { id: "c-2", body: "two", updatedAt: T(7), human: { status: "open" } }];
    event("comment.created");
    await tick(80);
    const second = listReq();
    await second.answer();
    await first.answer();
    expect(bodies()).toEqual(["one", "two"]);

    seq++; comments = comments.slice(1);
    event("comment.deleted");
    await tick(80);
    const third = listReq();
    seq++; comments = [];
    event("comment.deleted");
    await tick(80);
    const fourth = listReq();
    await third.answer();
    await fourth.answer();
    expect(bodies()).toEqual([]);
  });

  it("two bundles cross: the review keeps the newer state", async () => {
    const first = await reopened();
    seq++; review = { ...review, state: "submitted", updatedAt: T(7) };
    event("review.submitted");
    await tick(80);
    await bundleReq().answer();
    await first.answer();
    expect(ready().review.state).toBe("submitted");
    expect(ready().bundle.review.state).toBe("submitted");
  });

  it("a bundle asked for before Process review lands after it: the review stays submitted, and a fresh one is asked for", async () => {
    const stale = await reopened();
    store.applyReview(await now(api.submit("r")));
    await stale.answer();
    expect(ready().review.state).toBe("submitted");
    expect(sent.filter((s) => s === "GET /api/reviews/r")).toHaveLength(2);
    await tick(700); // even if the event never came
    await bundleReq().answer();
    expect(ready().bundle.review.state).toBe("submitted");
  });

  it("a change without an event (video info) survives a bundle asked for before it", async () => {
    const stale = await reopened();
    store.applyReview(await now(api.videoInfo("r", { duration: 9 })));
    await stale.answer();
    expect(ready().review.video?.duration).toBe(9);
  });

  it("a list asked for before an edit, a resolve or a delete never brings the old comment back", async () => {
    store.applyComment(await now(create("a")));
    store.applyComment(await now(create("b")));
    event("comment.created");
    await tick(80);
    const stale = listReq();
    store.applyComment(await now(api.patchComment("r", "c-1", { body: "a2" })));
    store.applyComment(await now(api.deleteComment("r", "c-2")));
    await stale.answer();
    expect(bodies()).toEqual(["a2"]);
    await settle();
    expect(bodies()).toEqual(["a2"]);
  });

  it("answers of two edits of one comment cross: the last write stays; a late edit never revives a deleted comment", async () => {
    store.applyComment(await now(create("a")));
    const p1 = api.patchComment("r", "c-1", { body: "first" }), r1 = writeReq();
    const p2 = api.patchComment("r", "c-1", { body: "second" }), r2 = writeReq();
    await r2.answer(); store.applyComment(await p2);
    await r1.answer(); store.applyComment(await p1);
    expect(bodies()).toEqual(["second"]);
    const p3 = api.patchComment("r", "c-1", { body: "third" }), r3 = writeReq();
    store.applyComment(await now(api.deleteComment("r", "c-1")));
    await r3.answer(); store.applyComment(await p3);
    expect(bodies()).toEqual([]);
  });

  it("the answer of a mutation lands after a list that already has a newer change of that comment", async () => {
    store.applyComment(await now(create("a")));
    const p = api.patchComment("r", "c-1", { body: "mine" }), late = writeReq();
    seq++; comments = [{ ...comments[0], human: { status: "verified" }, updatedAt: T(seq) }];
    event("comment.human_status");
    await tick(80);
    await listReq().answer();
    await late.answer(); store.applyComment(await p);
    expect(ready().comments[0].human.status).toBe("verified");
  });
});

describe("useReview: a dropped or failed answer does not leave the screen behind, without loops", () => {
  it("an answer dropped for missing a local change is asked for again, once", async () => {
    seq++; comments = [{ id: "c-1", body: "agent's", updatedAt: T(6), human: { status: "open" } }];
    event("comment.created");
    await tick(80);
    const stale = listReq();
    store.applyComment(await now(create("mine")));
    await stale.answer();
    expect(bodies()).toEqual(["mine"]);
    sent = [];
    await settle();
    expect(bodies()).toEqual(["agent's", "mine"]);
    expect(sent).toEqual(["GET /api/reviews/r/comments"]);
  });

  /** a comment of the agent whose refetch fails, like every later one until `ms` have passed */
  async function outage(ms: number): Promise<void> {
    seq++; comments = [{ id: "c-1", body: "missed", updatedAt: T(6), human: { status: "open" } }];
    event("comment.created");
    sent = [];
    for (let t = 0; t < ms; t += 100) { await tick(100); while (pending.length) await pending.shift()!.fail(); }
    expect(bodies()).toEqual([]);
  }

  it("the GETs fail for minutes with the stream up: retries slow down to one every 30 s, and the comment comes without a new event", async () => {
    await outage(5 * 60_000);
    expect(sent.length).toBeGreaterThan(8); // 1 + 3 quick + 5, 10, 20 s + one every 30 s
    expect(sent.length).toBeLessThanOrEqual(16);
    await tick(30_000);
    await listReq().answer();
    expect(bodies()).toEqual(["missed"]);
    sent = [];
    await tick(10 * 60_000);
    expect(sent).toEqual([]); // caught up: nothing more is asked for
  });

  it("the same for the bundle", async () => {
    seq++; review = { ...review, state: "submitted", updatedAt: T(6) };
    event("review.submitted");
    for (let i = 0; i < 600; i++) { await tick(100); while (pending.length) await pending.shift()!.fail(); }
    expect(ready().review.state).toBe("reviewing");
    await tick(30_000);
    await bundleReq().answer();
    expect(ready().review.state).toBe("submitted");
  });

  it.each([
    ["the page becomes visible", () => document.dispatchEvent(new Event("visibilitychange"))],
    ["the browser is back online", () => window.dispatchEvent(new Event("online"))],
    ["the stream reconnects", () => source.onopen()],
  ])("%s: it asks at once, and only when it is behind", async (_name, back) => {
    back();
    await tick(1000);
    expect(pending).toEqual([]);
    await outage(60_000);
    back(); back();
    await tick(1);
    expect(pending).toHaveLength(1);
    back(); // one is on its way already
    await tick(1);
    expect(pending).toHaveLength(1);
    await listReq().answer();
    expect(bodies()).toEqual(["missed"]);
  });

  it("a hidden page does not count as back; a request lost while away does not block the next one", async () => {
    seq++; comments = [{ id: "c-1", body: "missed", updatedAt: T(6), human: { status: "open" } }];
    event("comment.created");
    await tick(80);
    expect(pending).toHaveLength(1); // never answers
    await tick(60_000);
    Object.assign(document, { visibilityState: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    await tick(1);
    expect(pending).toHaveLength(1);
    Object.assign(document, { visibilityState: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
    await tick(1);
    await pending.pop()!.answer();
    expect(bodies()).toEqual(["missed"]);
  });

  it("the bundle brings what was missing: the slow retry of the list asks for nothing", async () => {
    await outage(20_000);
    seq++; event("review.state");
    await tick(80);
    await bundleReq().answer();
    expect(bodies()).toEqual(["missed"]);
    sent = [];
    await tick(120_000);
    expect(sent).toEqual([]);
  });

  it("leaving the review while behind leaves no timer and no request, also with one in flight", async () => {
    await outage(20_000);
    cell.cleanup!();
    expect(vi.getTimerCount()).toBe(0);
    sent = [];
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("online"));
    await tick(120_000);
    expect(sent).toEqual([]);

    store = useReview("r");
    await bundleReq().answer();
    seq++; event("comment.created");
    await tick(80);
    const late = listReq();
    cell.cleanup!();
    await late.fail();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a log that went back (recreated review) ends in the server's state, not in a loop", async () => {
    event("comment.created", 50);
    comments = [{ id: "c-1", body: "new log", updatedAt: T(6), human: { status: "open" } }];
    seq = 1;
    sent = [];
    await settle();
    expect(bodies()).toEqual(["new log"]);
    expect(sent.length).toBeLessThanOrEqual(4);
  });

  it("no extra load: a comment costs one list and no bundle; a burst of events costs one list", async () => {
    sent = [];
    store.applyComment(await now(create("a")));
    event("comment.created");
    await settle();
    expect(sent).toEqual(["POST /api/reviews/r/comments", "GET /api/reviews/r/comments"]);
    sent = [];
    for (let i = 0; i < 5; i++) { seq++; event("comment.agent_status"); }
    await settle();
    expect(sent).toEqual(["GET /api/reviews/r/comments"]);
  });
});
