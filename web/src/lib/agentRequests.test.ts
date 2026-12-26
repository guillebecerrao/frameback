import { describe, expect, it } from "vitest";
import type { AgentRequestView, FileEntry, PieceSummary } from "@core/api";
import { CONTEXT_ONLY_LABEL, CONTEXT_ONLY_TEXT, FRESH_MS, MAX_TEXT_BYTES, deliveryOf, requestReadiness, isNews, laterIso, latestDone, requestsChip, sessionPrompt, splitRequests, summarize, takeLegacySeen, textBytes, unseenDone } from "./agentRequests";

const r = (state: AgentRequestView["state"]): AgentRequestView => ({ id: "x", file: "contexto/pedidos/x.md", kind: "other", created: null, refs: [], pieces: [], text: "", textTruncated: false, state, stateAt: null, note: null, agent: null });

describe("agent requests helpers", () => {
  it("counts bytes as the server does (trimmed, LF)", () => {
    expect(textBytes(" ñ\r\n ")).toBe(2);
    expect(textBytes("ab")).toBe(2);
  });
  it("the session prompt names the project and the folder, nothing absolute", () => {
    const t = sessionPrompt("clientes/2026-11-01_demo_taller", "contexto/pedidos");
    expect(t).toContain("clientes/2026-11-01_demo_taller");
    expect(t).toContain("contexto/pedidos/");
    expect(t).not.toMatch(/^\//m);
  });
  it("summarizes open requests", () => {
    expect(summarize([])).toBe("");
    expect(summarize([r("pending"), r("pending"), r("picked"), r("done")])).toBe("2 pending · 1 taken");
    expect(summarize([r("done")])).toBe("1 request, none open");
  });
});

// ------------------------------------------------------------------ BL-112 ----

const NOW = Date.parse("2026-12-18T12:00:00Z");
const req = (over: Partial<AgentRequestView>): AgentRequestView => ({ ...r("pending"), ...over });
const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
};
const file = (path: string, version: number | null, mtime: string, over: Partial<FileEntry["asset"]> = {}): FileEntry => ({
  name: path.split("/").pop()!, path, type: "file", size: 1, mtime, class: "current", media: path.endsWith(".mp4") ? "video" : "image",
  asset: { name: "", topic: "t", situation: "s", piece: "reel", format: "reel", pieceNumber: null, pieceSlug: null, artifact: "video", ratio: null, variant: null, version, final: false, ext: "mp4", sidecar: null, mediaKind: "video", base: "", ...over } as FileEntry["asset"],
});
const routes = { review: (p: string, v: number | null) => `/review/${p}?v=${v}`, publish: (p: string) => `/publish/${p}` };

describe("BL-112 · state at a glance", () => {
  it("news: after the marker; without one only when recent", () => {
    expect(isNews("2026-12-18T10:00:00Z", "2026-12-18T09:00:00Z", NOW)).toBe(true);
    expect(isNews("2026-12-18T10:00:00Z", "2026-12-18T10:00:00Z", NOW)).toBe(false);
    expect(isNews(new Date(NOW - FRESH_MS + 1000).toISOString(), null, NOW)).toBe(true);
    expect(isNews(new Date(NOW - FRESH_MS - 1000).toISOString(), null, NOW)).toBe(false);
    expect(isNews(null, null, NOW)).toBe(false);
  });

  it("unseen done uses the status file time, newest first; latestDone is what 'seen' moves to", () => {
    const list = [
      req({ id: "a", state: "done", stateChangedAt: "2026-12-18T10:00:00Z" }),
      req({ id: "b", state: "done", stateAt: "2026-12-18T11:00:00Z", stateChangedAt: null }),
      req({ id: "c", state: "declined", stateChangedAt: "2026-12-18T11:30:00Z" }),
      req({ id: "d", state: "pending" }),
    ];
    expect(unseenDone(list, "2026-12-18T09:00:00Z", NOW).map((x) => x.id)).toEqual(["b", "a"]);
    expect(unseenDone(list, "2026-12-18T10:30:00Z", NOW).map((x) => x.id)).toEqual(["b"]);
    expect(latestDone(list)).toBe("2026-12-18T11:00:00Z");
    expect(splitRequests(list)).toMatchObject({ open: [{ id: "d" }], finished: [{ id: "a" }, { id: "b" }, { id: "c" }] });
  });

  it("BL-136: the marker this browser kept is taken once, to hand it to the server", () => {
    const kept = new Map([["frameback:requests-seen:p", "2026-12-18T10:00:00Z"], ["frameback:requests-seen:bad", "not a date"]]);
    const st = { getItem: (k: string) => kept.get(k) ?? null, removeItem: (k: string) => void kept.delete(k) };
    expect(takeLegacySeen("p", st)).toBe("2026-12-18T10:00:00Z");
    expect(takeLegacySeen("p", st)).toBeNull();
    expect(takeLegacySeen("bad", st)).toBeNull();
    expect(kept.size).toBe(0);
    expect(takeLegacySeen("p", { getItem: () => { throw new Error("denied"); }, removeItem: () => {} })).toBeNull();
    expect(laterIso("2026-12-18T10:00:00Z", "2026-12-18T09:00:00.000Z")).toBe("2026-12-18T10:00:00Z");
    expect(laterIso(null, "2026-12-18T09:00:00.000Z")).toBe("2026-12-18T09:00:00.000Z");
    expect(laterIso(undefined, null)).toBeNull();
  });

  it("the Home chip: done news first, then open requests, else nothing", () => {
    expect(requestsChip(undefined, null, NOW)).toBeNull();
    expect(requestsChip({ open: 2, done: 1, lastDoneAt: "2026-12-18T10:00:00Z" }, null, NOW)).toEqual({ text: "Agent: done", tone: "agent-done" });
    expect(requestsChip({ open: 2, done: 1, lastDoneAt: "2026-12-18T10:00:00Z" }, "2026-12-18T10:00:00Z", NOW)).toEqual({ text: "2 requests open", tone: "agent-open" });
    expect(requestsChip({ open: 1, done: 0, lastDoneAt: null }, null, NOW)?.text).toBe("1 request open");
    expect(requestsChip({ open: 0, done: 3, lastDoneAt: "2026-12-18T10:00:00Z" }, "2026-12-18T11:00:00Z", NOW)).toBeNull();
  });

  it("delivery: the newest video version of its pieces written after the request; else none", () => {
    const pieces: PieceSummary[] = [{ id: "reel", format: "reel", declared: true, artifacts: [
      { artifact: "video", final: null, current: [file("entregas/reel/x_reel_v02.mp4", 2, "2026-12-18T11:00:00Z")], previous: [file("entregas/reel/x_reel_v01.mp4", 1, "2026-12-17T09:00:00Z")] },
      { artifact: "cover-9x16", final: null, current: [file("entregas/reel/x_reel_cover-9x16_v03.jpg", 3, "2026-12-18T11:10:00Z", { artifact: "cover-9x16", mediaKind: "image", ext: "jpg" })], previous: [] },
    ] }];
    const done = req({ state: "done", kind: "first-version", pieces: ["reel"], created: "2026-12-18T10:00:00Z", stateChangedAt: "2026-12-18T11:20:00Z" });
    expect(deliveryOf(done, pieces, routes)).toEqual({ label: "v02 · reel", href: "/review/reel?v=2" });
    // the only video is older than the request: no link
    expect(deliveryOf({ ...done, created: "2026-12-18T11:30:00Z" }, pieces, routes)).toBeNull();
    // asset request: that artifact of its piece, in Publish
    const asset = { ...done, kind: "generate" as const, asset: { kind: "generate" as const, artifact: "cover-9x16" as const } };
    expect(deliveryOf(asset, pieces, routes)).toEqual({ label: "Cover 9:16 v03 · reel", href: "/publish/reel" });
    // no pieces, not done, no time, unknown piece: nothing inferred
    expect(deliveryOf({ ...done, pieces: [] }, pieces, routes)).toBeNull();
    expect(deliveryOf({ ...done, state: "picked" }, pieces, routes)).toBeNull();
    expect(deliveryOf({ ...done, created: null }, pieces, routes)).toBeNull();
    expect(deliveryOf({ ...done, stateChangedAt: null, stateAt: null }, pieces, routes)).toBeNull();
    expect(deliveryOf({ ...done, pieces: ["yt"] }, pieces, routes)).toBeNull();
    expect(deliveryOf(done, undefined, routes)).toBeNull();
  });

  it("delivery: only versions written between the request and its Done (+2 min); later versions answer other requests", () => {
    const v = (n: number, mtime: string) => file(`entregas/reel/x_reel_v0${n}.mp4`, n, mtime);
    const pieces: PieceSummary[] = [{ id: "reel", format: "reel", declared: true, artifacts: [
      { artifact: "video", final: null, current: [v(3, "2026-12-18T15:00:00Z")], previous: [v(1, "2026-12-18T10:30:00Z"), v(2, "2026-12-18T13:00:00Z")] },
    ] }];
    // request t0, v01 t1, done t2, then v02 and v03
    const done = req({ state: "done", kind: "first-version", pieces: ["reel"], created: "2026-12-18T10:00:00Z", stateChangedAt: "2026-12-18T10:35:00Z" });
    expect(deliveryOf(done, pieces, routes)).toEqual({ label: "v01 · reel", href: "/review/reel?v=1" });
    // the file written just after the sidecar (within 2 min) still counts; beyond that it does not
    expect(deliveryOf({ ...done, stateChangedAt: "2026-12-18T10:28:30Z" }, pieces, routes)?.label).toBe("v01 · reel");
    expect(deliveryOf({ ...done, stateChangedAt: "2026-12-18T10:27:00Z" }, pieces, routes)).toBeNull();
    // without the sidecar's mtime, the agent's `at` bounds the window
    expect(deliveryOf({ ...done, stateChangedAt: null, stateAt: "2026-12-18T10:35:00Z" }, pieces, routes)?.label).toBe("v01 · reel");
  });
});

// ------------------------------------------------------------------ BL-117 ----

describe("requestReadiness (BL-117)", () => {
  const refs = ["contexto/brief.md"];
  it("a typed text is enough, and wins over the default text", () => {
    expect(requestReadiness({ text: "A 30 s reel", refs: [], contextOnly: false })).toEqual({ ready: true, text: "A 30 s reel", reason: null });
    expect(requestReadiness({ text: "A 30 s reel", refs, contextOnly: true }).text).toBe("A 30 s reel");
  });
  it("no text and no files: not ready, and says why", () => {
    const r = requestReadiness({ text: "  \n ", refs: [], contextOnly: false });
    expect(r.ready).toBe(false);
    expect(r.reason).toBe("Write what you need for the agent.");
  });
  it("no text with files: the reason offers the box; ticked, it saves the default text", () => {
    const off = requestReadiness({ text: "", refs, contextOnly: false });
    expect(off.ready).toBe(false);
    expect(off.reason).toContain(CONTEXT_ONLY_LABEL);
    expect(requestReadiness({ text: "", refs, contextOnly: true })).toEqual({ ready: true, text: CONTEXT_ONLY_TEXT, reason: null });
  });
  it("the box does not count without files", () => {
    expect(requestReadiness({ text: "", refs: [], contextOnly: true }).ready).toBe(false);
  });
  it("too long is never ready, ticked or not", () => {
    const r = requestReadiness({ text: "x".repeat(MAX_TEXT_BYTES + 1), refs, contextOnly: true });
    expect(r.ready).toBe(false);
    expect(r.reason).toMatch(/too long/);
  });
});
