import { describe, expect, it } from "vitest";
import type { AgentRequestView } from "@core/api";
import type { Comment } from "@core/schema";
import {
  FAST_PENDING_MS, POLL_FAST_MS, finishedSince, POLL_SLOW_MS, commentNote, commentStep, isOpenState, liveLine, newIdempotencyKey, openDuplicate, openReviewAsk, pollMs,
  reviewAsks, sameAsk, sendGuard, stepOf,
} from "./requestLive";
import { askTitle, withJustSent } from "./askAgent";

const NOW = Date.parse("2026-12-18T01:30:00Z");
const req = (over: Partial<AgentRequestView>): AgentRequestView => ({
  id: "x", file: "contexto/pedidos/x.md", kind: "generate", created: "2026-12-18T01:06:00Z", refs: [], pieces: ["reel"], text: "", textTruncated: false,
  asset: { kind: "generate", artifact: "cover-9x16" }, state: "pending", stateAt: null, note: null, agent: null, ...over,
});

describe("BL-114 · steps and lines", () => {
  it("maps the sidecar state to Sent → Received → Done / Declined", () => {
    expect(stepOf("pending")).toBe("sent");
    expect(stepOf("picked")).toBe("received");
    expect(stepOf("done")).toBe("done");
    expect(stepOf("declined")).toBe("declined");
    expect(stepOf("invalid")).toBe("unknown");
    expect(["pending", "picked", "done", "declined", "invalid"].filter((s) => isOpenState(s as AgentRequestView["state"]))).toEqual(["pending", "picked"]);
  });
  it("Sent says whether a session listens; Received says the Mac session took it; Done / Declined carry the note", () => {
    expect(liveLine("sent", false, null)).toBe("No agent session is listening now; the next session will take it.");
    expect(liveLine("sent", true, null)).toMatch(/listening: it will take it now/);
    expect(liveLine("sent", null, null)).toMatch(/next agent session/);
    expect(liveLine("received", false, "on it")).toBe("The Mac session took it and is working on it.");
    expect(liveLine("done", null, "  Cover 9:16 v03 in publicacion/reel  ")).toBe("Cover 9:16 v03 in publicacion/reel");
    expect(liveLine("done", null, null)).toMatch(/no note/);
    expect(liveLine("declined", null, "No video yet")).toBe("No video yet");
  });
});

describe("BL-114 · duplicate match", () => {
  const cover = { kind: "generate" as const, pieces: ["reel"], artifact: "cover-9x16" };
  it("same kind + same piece + same artifact is the same ask, whatever the count or base", () => {
    expect(sameAsk(req({}), cover)).toBe(true);
    expect(sameAsk(req({ kind: "variants", asset: { kind: "variants", count: 3, artifact: "cover-9x16" } }), { ...cover, kind: "variants" })).toBe(true);
    expect(sameAsk(req({}), { ...cover, artifact: "cover-4x5" })).toBe(false);
    expect(sameAsk(req({}), { ...cover, pieces: ["yt"] })).toBe(false);
    expect(sameAsk(req({}), { ...cover, kind: "redo" })).toBe(false);
    // an asset request never matches a project request of the same kind, and back
    expect(sameAsk(req({ kind: "variants", asset: null }), { kind: "variants", pieces: ["reel"], artifact: "cover-9x16" })).toBe(false);
    expect(sameAsk(req({ kind: "variants", asset: null }), { kind: "variants", pieces: ["reel"] })).toBe(true);
  });
  it("project requests: pieces compare as a set; `other` also needs the same text", () => {
    const p = req({ kind: "first-version", asset: null, pieces: ["yt", "reel"] });
    expect(sameAsk(p, { kind: "first-version", pieces: ["reel", "yt"] })).toBe(true);
    expect(sameAsk(p, { kind: "first-version", pieces: ["reel"] })).toBe(false);
    const o = req({ kind: "other", asset: null, pieces: [], text: "Add  music\nto the intro" });
    expect(sameAsk(o, { kind: "other", pieces: [], text: "add music to the intro" })).toBe(true);
    expect(sameAsk(o, { kind: "other", pieces: [], text: "Something else" })).toBe(false);
  });
  it("only an OPEN twin counts (pending or taken), the newest first", () => {
    const list = [req({ id: "b", state: "done" }), req({ id: "a", state: "picked" }), req({ id: "z", state: "pending" })];
    expect(openDuplicate(list, cover)?.id).toBe("a");
    expect(openDuplicate([req({ state: "done" }), req({ state: "declined" }), req({ state: "invalid" })], cover)).toBeNull();
    // the real case: two "generate cover-9x16" for the same piece 23 minutes apart
    expect(openDuplicate([req({ id: "2026-12-18T010600_generate" })], cover)?.id).toBe("2026-12-18T010600_generate");
  });
});

describe("BL-114 · polling", () => {
  it("5 s while a watched request is open, else 20 s", () => {
    const list = [req({ id: "a", state: "picked" }), req({ id: "b", state: "done" })];
    expect(pollMs(list, [], { now: NOW })).toBe(POLL_SLOW_MS);
    expect(pollMs(list, ["b"], { now: NOW })).toBe(POLL_SLOW_MS);
    expect(pollMs(list, ["a"], { now: NOW })).toBe(POLL_FAST_MS);
    expect(pollMs(null, ["a"], { now: NOW })).toBe(POLL_SLOW_MS);
  });
  it("a pending request nobody listens to is fast only while fresh", () => {
    const fresh = req({ id: "p", created: new Date(NOW - 60_000).toISOString() });
    const old = req({ id: "p", created: new Date(NOW - FAST_PENDING_MS - 1).toISOString() });
    expect(pollMs([fresh], ["p"], { listening: false, now: NOW })).toBe(POLL_FAST_MS);
    expect(pollMs([old], ["p"], { listening: false, now: NOW })).toBe(POLL_SLOW_MS);
    expect(pollMs([old], ["p"], { listening: true, now: NOW })).toBe(POLL_FAST_MS);
    expect(pollMs([{ ...old, state: "picked" }], ["p"], { listening: false, now: NOW })).toBe(POLL_FAST_MS);
  });
});

describe("BL-114 · one send at a time", () => {
  it("a second tap while the first is in flight does nothing; the key is kept for a retry and renewed after success", async () => {
    const g = sendGuard();
    const keys: string[] = [];
    let release!: () => void;
    const first = g.run((k) => { keys.push(k); return new Promise<string>((r) => { release = () => r("ok"); }); });
    expect(g.busy).toBe(true);
    expect(await g.run(async (k) => { keys.push(k); return "twice"; })).toBeNull();
    release();
    expect(await first).toBe("ok");
    expect(keys).toHaveLength(1);
    // a failed send keeps the key: the retry is the same request for the server
    await expect(g.run(async (k) => { keys.push(k); throw new Error("offline"); })).rejects.toThrow("offline");
    await g.run(async (k) => { keys.push(k); return 1; });
    expect(keys[1]).toBe(keys[2]);
    expect(keys[1]).not.toBe(keys[0]);
    expect(g.busy).toBe(false);
  });
  it("keys fit the server's pattern", () => {
    for (let i = 0; i < 20; i++) expect(newIdempotencyKey()).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(newIdempotencyKey(() => 0.5)).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });
});

const comment = (id: string, over: Partial<Comment> & { agentStatus?: Comment["agent"]["status"] } = {}): Comment => ({
  schemaVersion: 1, id, createdAt: over.createdAt ?? "2026-12-18T01:00:00Z", updatedAt: "2026-12-18T01:00:00Z",
  anchor: { scope: "video" } as Comment["anchor"], category: "other", priority: "should", body: "more", human: { status: "open", revision: 1, ...(over.human ?? {}) },
  agent: { status: over.agentStatus ?? "pending", reply: over.agent?.reply ?? null }, thread: over.thread ?? [],
  request: over.request === undefined ? { kind: "variants", count: 3 } : over.request,
} as Comment);

describe("BL-114 · the covers review's asks (request-comments)", () => {
  it("reads the step from the agent's status of the comment", () => {
    expect(commentStep(undefined, "open")).toBe("sent");
    expect(commentStep("pending", "open")).toBe("sent");
    for (const s of ["acknowledged", "in_progress", "prepared", "needs_info"] as const) expect(commentStep(s, "open")).toBe("received");
    expect(commentStep("applied", "open")).toBe("done");
    expect(commentStep("declined", "open")).toBe("declined");
    expect(commentStep("pending", "resolved_by_human")).toBe("done");
  });
  it("lists the variants asks newest first, without deleted ones or plain comments; finds the open one", () => {
    const list = [
      comment("c-0001", { createdAt: "2026-12-18T01:00:00Z", agentStatus: "applied" }),
      comment("c-0002", { createdAt: "2026-12-18T01:10:00Z", agentStatus: "in_progress" }),
      comment("c-0003", { createdAt: "2026-12-18T01:20:00Z", human: { status: "deleted", revision: 1 } }),
      comment("c-0004", { createdAt: "2026-12-18T01:30:00Z", request: null }),
    ];
    expect(reviewAsks(list).map((c) => c.id)).toEqual(["c-0002", "c-0001"]);
    expect(openReviewAsk(list)?.id).toBe("c-0002");
    expect(openReviewAsk([list[0]])).toBeNull();
  });
  it("the note is the agent's reply, else its last message", () => {
    expect(commentNote(comment("c-0001", { agent: { status: "applied", reply: "v04 with 3 variants" } as Comment["agent"] }))).toBe("v04 with 3 variants");
    expect(commentNote(comment("c-0001", { thread: [{ author: "agent", at: "x", text: "first" }, { author: "human", at: "y", text: "ok" }, { author: "agent", at: "z", text: "last" }] as Comment["thread"] }))).toBe("last");
    expect(commentNote(comment("c-0001"))).toBeNull();
  });
});

describe("BL-114 · Publish card helpers", () => {
  it("titles in words", () => {
    expect(askTitle({ kind: "generate", artifact: "cover-9x16" })).toBe("Generate cover 9:16");
    expect(askTitle({ kind: "variants", count: 3, artifact: "thumb-16x9", basedOn: "x_thumb-16x9_b_v02" })).toBe("3 variants of thumb 16:9 (on B)");
    expect(askTitle({ kind: "redo", artifact: "post", from: "scratch" })).toBe("Redo post text from scratch");
    expect(askTitle(null)).toBe("Request");
  });
  it("shows a request just sent before the shared poll brings it, once", () => {
    const sent = req({ id: "new" });
    expect(withJustSent([], [sent], "reel", "cover-9x16").map((r) => r.id)).toEqual(["new"]);
    expect(withJustSent([sent], [sent], "reel", "cover-9x16").map((r) => r.id)).toEqual(["new"]);
    expect(withJustSent([], [sent], "yt", "cover-9x16")).toEqual([]);
    expect(withJustSent([], [sent], "reel", "post")).toEqual([]);
  });
});

describe("BL-114 · re-read the project when a request finishes (for its delivery link)", () => {
  it("true only on the open → done / declined transition, never on a first read or a quiet poll", () => {
    const open = [req({ id: "a", state: "picked" }), req({ id: "b", state: "pending" })];
    expect(finishedSince(null, open)).toBe(false);
    expect(finishedSince(open, open)).toBe(false);
    expect(finishedSince(open, [req({ id: "a", state: "done" }), open[1]])).toBe(true);
    expect(finishedSince(open, [open[0], req({ id: "b", state: "declined" })])).toBe(true);
    const after = [req({ id: "a", state: "done" }), open[1]];
    expect(finishedSince(after, after)).toBe(false); // the next poll: already done, no second re-read
    expect(finishedSince([], [req({ id: "c", state: "done" })])).toBe(false); // new and already done: nothing seen open
    expect(finishedSince(open, null)).toBe(false);
  });
});
