import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./server.js";
import * as S from "../core/store.js";
import { ASSET_PIECE_DIR, ASSET_PROJECT } from "../core/__fixtures__/assets/index.js";

let tmp: string;
let video: string;
let dir: string;
let client: Client;

/** A valid 1x1 JPEG header-ish payload is enough: the server only base64-encodes the bytes. */
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);

const nc = (body: string, start = 1) => ({ anchor: { time: { start } }, category: "framing" as const, body });

async function call(name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  return { res, content, json: () => JSON.parse(content[0].text as string) };
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-mcp-"));
  video = path.join(tmp, "final_v1.mp4");
  await fs.writeFile(video, "x");
  ({ dir } = await S.openReview(video));
  const server = createMcpServer({ root: tmp });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
});

afterEach(async () => {
  await client.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("frameback MCP server", () => {
  it("advertises instructions and every tool", async () => {
    expect(client.getInstructions()).toContain("frameback_wait_for_events");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "frameback_deliver_final", "frameback_export", "frameback_get_comment", "frameback_get_review", "frameback_get_script", "frameback_list_reviews", "frameback_open_asset",
      "frameback_reply", "frameback_set_review_state", "frameback_update_comment", "frameback_wait_for_events",
    ]);
  });

  it("lists reviews under the root and skips node_modules", async () => {
    await S.createComment(dir, nc("a"));
    const hidden = path.join(tmp, "node_modules", "pkg", "x_v1.mp4");
    await fs.mkdir(path.dirname(hidden), { recursive: true });
    await fs.writeFile(hidden, "x");
    await S.openReview(hidden);

    const out = (await call("frameback_list_reviews")).json();
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ id: "final_v1", dir, state: "reviewing", round: 1, lastSeq: 2 });
    expect(out[0].counts.total).toBe(1);

    expect((await call("frameback_list_reviews", { maxDepth: 0 })).json()).toEqual([]);
  });

  it("gets a review with compact comments and accepts a video path", async () => {
    await S.createComment(dir, nc("later", 5));
    await S.createComment(dir, { ...nc("earlier", 2), anchor: { time: { start: 2 }, region: { shape: "point", x: 0.5, y: 0.5 } } });
    const out = (await call("frameback_get_review", { review: "final_v1.mp4" })).json();
    expect(out.review.state).toBe("reviewing");
    expect(out.comments.map((c: { body: string }) => c.body)).toEqual(["earlier", "later"]);
    expect(out.comments[0]).toMatchObject({ agentStatus: "pending", stale: false, hasSnapshot: false });
    expect(out.timeline).toBeNull();
    expect(out.lastSeq).toBe(3);
  });

  it("general comments (BL-080): listed first with scope video, explicit in get_comment, wait_for_events and the instructions", async () => {
    await S.createComment(dir, nc("timed", 2));
    await S.createComment(dir, { anchor: { scope: "video" }, category: "pacing", body: "slow overall" });
    expect(client.getInstructions()).toMatch(/scope \\?"video\\?".*WHOLE video/);
    const out = (await call("frameback_get_review", { review: dir })).json();
    expect(out.comments.map((c: { body: string; scope: string | null }) => [c.body, c.scope])).toEqual([["slow overall", "video"], ["timed", null]]);
    const one = await call("frameback_get_comment", { review: dir, id: "c-0002" });
    expect(one.json()).toMatchObject({ scope: "video", target: null, anchor: { scope: "video" } });
    expect(one.content).toHaveLength(1);
    const ev = (await call("frameback_wait_for_events", { review: dir, sinceSeq: 0, timeoutSec: 1 })).json();
    expect(ev.events.find((e: { commentId?: string }) => e.commentId === "c-0002").data.scope).toBe("video");
    const { tools } = await client.listTools();
    expect(tools.find((t) => t.name === "frameback_wait_for_events")!.description).toContain('data.scope: "video"');
  });

  it("returns the snapshot as image content", async () => {
    const c = await S.createComment(dir, nc("see frame"), { snapshot: JPEG });
    const { content } = await call("frameback_get_comment", { review: dir, id: c.id });
    expect(content[0].type).toBe("text");
    expect(JSON.parse(content[0].text!).body).toBe("see frame");
    expect(content[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
    expect(Buffer.from(content[1].data!, "base64").equals(JPEG)).toBe(true);
  });

  it("returns only text when the comment has no snapshot", async () => {
    const c = await S.createComment(dir, nc("no frame"));
    const { content } = await call("frameback_get_comment", { review: dir, id: c.id });
    expect(content).toHaveLength(1);
  });

  it("updates agent fields, replies, and persists through the store", async () => {
    const c = await S.createComment(dir, nc("fix it"));
    const upd = (await call("frameback_update_comment", { review: dir, id: c.id, status: "prepared", plan: "crop 5%" })).json();
    expect(upd).toMatchObject({ agentStatus: "prepared", stale: false });
    await call("frameback_reply", { review: dir, id: c.id, text: "Done, cropped." });
    await call("frameback_reply", { review: dir, id: c.id, text: "Which side?", asks: true });
    const stored = await S.readComment(dir, c.id);
    expect(stored.agent).toMatchObject({ status: "prepared", plan: "crop 5%" });
    // BL-073: informative by default, a question only with asks: true
    expect(stored.thread).toMatchObject([{ author: "agent", text: "Done, cropped.", asks: false }, { author: "agent", text: "Which side?", asks: true }]);
    expect(S.isUnansweredQuestion(stored)).toBe(true);
  });

  it("applied covers only what was handed over, and the answer brings what was not", async () => {
    const c = await S.createComment(dir, nc("title"));
    const apply = async (o = {}) => (await call("frameback_update_comment", { review: dir, id: c.id, status: "applied", ...o })).json();
    await S.addThreadMessage(dir, c.id, "human", "change the title");
    await call("frameback_get_comment", { review: dir, id: c.id });
    await S.addThreadMessage(dir, c.id, "human", "and remove the music");
    expect(await apply()).toMatchObject({ notCovered: [{ message: 2, text: "and remove the music" }], note: expect.stringContaining("seenMessages") });
    expect((await call("frameback_get_review", { review: dir })).json().comments[0].newMessages).toBe(1);
    expect((await apply()).notCovered).toBeUndefined();
    // also read when it arrives as an event, only if nothing before it was skipped
    const seq = await S.lastSeq(dir);
    await S.addThreadMessage(dir, c.id, "human", "and the logo");
    const { events } = (await call("frameback_wait_for_events", { review: dir, sinceSeq: seq, timeoutSec: 1 })).json();
    expect(events[0].data.message).toBe(3);
    expect((await apply()).notCovered).toBeUndefined();
    await S.addThreadMessage(dir, c.id, "human", "four");
    const skipped = await S.lastSeq(dir);
    await S.addThreadMessage(dir, c.id, "human", "five");
    await call("frameback_wait_for_events", { review: dir, sinceSeq: skipped, timeoutSec: 1 });
    expect((await apply()).notCovered.map((m: { text: string }) => m.text)).toEqual(["four", "five"]);
    expect((await apply({ seenMessages: 4 })).notCovered).toHaveLength(1);
  });

  it.each(["frameback_get_comment", "frameback_get_review", "frameback_export", "frameback_wait_for_events"])("edited after %s gave it: applied leaves it stale and brings the new text; the second one closes it", async (tool) => {
    const { id } = await S.createComment(dir, nc("title in blue"));
    const apply = async (o = {}) => (await call("frameback_update_comment", { review: dir, id, status: "applied", ...o })).json();
    await call(tool, { review: dir, ...(tool === "frameback_get_comment" ? { id } : tool === "frameback_wait_for_events" ? { timeoutSec: 1 } : {}) });
    await S.updateCommentHuman(dir, id, { body: "title in green, no music" });
    await S.addThreadMessage(dir, id, "human", "and the logo");
    expect(await apply()).toMatchObject({ stale: true, edited: { revision: 2, body: "title in green, no music" }, notCovered: [{ message: 1, text: "and the logo" }], note: expect.stringContaining("edited") });
    const second = await apply();
    expect(second).toMatchObject({ stale: false, newMessages: 0 });
    expect(second.edited ?? second.notCovered ?? second.note).toBeUndefined();
    const before = await S.readComment(dir, id);
    const { res, content } = await call("frameback_update_comment", { review: dir, id, status: "prepared", seenMessages: 2 });
    expect(res.isError).toBe(true);
    expect(content[0].text).toMatch(/has 1 message/);
    expect(await S.readComment(dir, id)).toEqual(before);
  });

  it("frameback_reply delivers attachments and opens general messages (BL-089)", async () => {
    const c = await S.createComment(dir, nc("variations"));
    const videoDir = path.dirname(await S.videoPathOf(dir));
    await fs.writeFile(path.join(videoDir, "var-a.png"), "a");
    const got = (await call("frameback_reply", { review: dir, id: c.id, text: "Option A", attachments: [{ path: "var-a.png", label: "A" }] })).json();
    expect(got.thread.at(-1)).toMatchObject({ author: "agent", attachments: [{ path: "var-a.png", label: "A", kind: "image" }] });
    const general = (await call("frameback_reply", { review: dir, general: true, text: "Here is a draft", attachments: [{ path: path.join(videoDir, "var-a.png") }] })).json();
    expect(general.openedBy).toBe("agent");
    const all = (await call("frameback_get_review", { review: dir })).json().comments as { id: string; message: string | null }[];
    expect(all.find((x) => x.id === general.id)!.message).toBe("message opened by the agent"); // BL-158
    expect(all.find((x) => x.id === c.id)!.message).toBeNull();
    const res = await call("frameback_reply", { review: dir, id: c.id, text: "x", attachments: [{ path: "/etc/hosts" }] });
    expect(res.res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/outside the project folder/);
    const listed = (await call("frameback_get_comment", { review: dir, id: c.id })).json();
    expect(listed.thread[0].attachments[0].path).toBe("var-a.png");
    expect(listed.attachmentsRoot).toBe(await fs.realpath(videoDir));
    const review = (await call("frameback_get_review", { review: dir })).json();
    expect(review.comments.find((x: { id: string }) => x.id === c.id).attachments).toEqual(["var-a.png"]);
  });

  it("wait_for_events leaves a presence file with the delivered seq (BL-077)", async () => {
    await S.createComment(dir, nc("a"));
    const got = (await call("frameback_wait_for_events", { review: dir, sinceSeq: 0, timeoutSec: 1 })).json();
    expect(got.lastSeq).toBe(2);
    const file = JSON.parse(await fs.readFile(path.join(dir, ".cursors", "mcp.json"), "utf8"));
    expect(file).toMatchObject({ seq: 2, kind: "mcp", heartbeatAt: expect.any(String), ttlMs: 120_000 });
    const { readPresence } = await import("../core/presence.js");
    expect(await readPresence(dir)).toMatchObject({ status: "listening", readSeq: 2, unread: { count: 0 } });
  });

  it("writes a script change proposal (BL-041) and reports it in the compact view; a bad one is an error", async () => {
    const { parseScript } = await import("../core/script.js");
    const fix = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "core", "__fixtures__", "script", "proposal-v1.script.json");
    const parsed = parseScript(await fs.readFile(fix, "utf8"));
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    const v = path.join(tmp, "scripted_v1.mp4");
    await fs.writeFile(v, "x");
    const { dir: sd } = await S.openReview(v, { script: { script: parsed.script, status: "unverified" } });
    const c = await S.createComment(sd, nc("sharper hook"));
    const proposal = { target: { kind: "guideline", id: "g-palette" }, before: "Two accent colors max", after: "One accent color" };
    const upd = (await call("frameback_update_comment", { review: sd, id: c.id, status: "prepared", proposal })).json();
    expect(upd).toMatchObject({ proposal: { revision: 1, after: "One accent color", target: { kind: "guideline", scriptVersion: 1 } }, proposalAccepted: false });
    const res = await client.callTool({ name: "frameback_update_comment", arguments: { review: sd, id: c.id, proposal: { ...proposal, before: "Three colors" } } });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toMatch(/before does not match/);
  });

  it("never reads a snapshot outside the review folder, and clamps a foreign sinceSeq", async () => {
    const c = await S.createComment(dir, nc("a"));
    const secret = path.join(tmp, "secret.txt");
    await fs.writeFile(secret, "SECRETDATA");
    const file = S.p.comment(dir, c.id);
    await fs.writeFile(file, JSON.stringify({ ...c, snapshot: secret }));
    const got = (await call("frameback_get_comment", { review: dir, id: c.id })).content;
    expect(got.some((x) => x.type === "image")).toBe(false);
    expect(JSON.stringify(got)).not.toContain(Buffer.from("SECRETDATA").toString("base64"));

    const waited = (await call("frameback_wait_for_events", { review: dir, sinceSeq: 9999, timeoutSec: 1 })).json();
    expect(waited).toMatchObject({ timedOut: true, reset: true, lastSeq: await S.lastSeq(dir) });
    const typo = (await call("frameback_wait_for_events", { review: path.join(tmp, "typo.mp4"), timeoutSec: 1 })).json();
    expect(typo).toMatchObject({ reviewExists: false });
  });

  it("sets the review state and the next video", async () => {
    await S.submitReview(dir);
    await fs.writeFile(path.join(path.dirname(video), "final_v2.mp4"), "x");
    const out = (await call("frameback_set_review_state", { review: dir, state: "delivered", nextVideo: "final_v2.mp4" })).json();
    expect(out).toMatchObject({ state: "delivered", nextVideo: "../../final_v2.mp4" });
  });

  it("BL-141: gives the review back with a note when there is nothing to change; it cannot without one", async () => {
    await S.submitReview(dir);
    await call("frameback_set_review_state", { review: dir, state: "reviewing" });
    expect((await S.readReview(dir)).state).toBe("submitted");
    const out = (await call("frameback_set_review_state", { review: dir, state: "reviewing", note: "Nothing to change." })).json();
    expect(out).toMatchObject({ state: "reviewing", round: 1 });
  });

  it("wait_for_events returns an event written concurrently", async () => {
    const start = await S.lastSeq(dir);
    const waiting = call("frameback_wait_for_events", { review: video, sinceSeq: start, timeoutSec: 10 });
    setTimeout(() => void S.createComment(dir, nc("live")), 300);
    const out = (await waiting).json();
    expect(out.timedOut).toBe(false);
    expect(out.events.map((e: { type: string }) => e.type)).toEqual(["comment.created"]);
    expect(out.lastSeq).toBe(start + 1);
  });

  it("wait_for_events filters by type but still advances lastSeq, and times out cleanly", async () => {
    await S.createComment(dir, nc("x"));
    const waiting = call("frameback_wait_for_events", { review: dir, sinceSeq: 0, timeoutSec: 10, types: ["review.submitted"] });
    setTimeout(() => void S.submitReview(dir), 300);
    const out = (await waiting).json();
    expect(out.events.map((e: { type: string }) => e.type)).toEqual(["review.submitted"]);
    expect(out.lastSeq).toBeGreaterThan(2);

    const idle = (await call("frameback_wait_for_events", { review: dir, sinceSeq: out.lastSeq, timeoutSec: 1 })).json();
    expect(idle).toMatchObject({ events: [], lastSeq: out.lastSeq, timedOut: true, reviewExists: true });
  });

  it("wait_for_events waits for a review that does not exist yet", async () => {
    const later = path.join(tmp, "later_v1.mp4");
    await fs.writeFile(later, "x");
    const waiting = call("frameback_wait_for_events", { review: later, timeoutSec: 10 });
    setTimeout(() => void S.openReview(later), 300);
    const out = (await waiting).json();
    expect(out.events.map((e: { type: string }) => e.type)).toEqual(["review.opened"]);
  });

  it("reports errors as tool errors, not protocol failures", async () => {
    const missing = await call("frameback_get_review", { review: path.join(tmp, "nope_v1.mp4") });
    expect(missing.res.isError).toBe(true);
    expect(missing.content[0].text).toContain("no review found");

    const noComment = await call("frameback_get_comment", { review: dir, id: "c-0099" });
    expect(noComment.res.isError).toBe(true);

    const exported = await call("frameback_export", { review: dir });
    expect(typeof exported.content[0].text).toBe("string");
  });

  it("exposes the frozen script and the target of a comment", async () => {
    const none = (await call("frameback_get_script", { review: dir })).json();
    expect(none.script).toBeNull();
    const fixture = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "core", "__fixtures__", "script", "prewritten.script.json");
    await fs.copyFile(fixture, path.join(dir, "script.json"));
    const got = (await call("frameback_get_script", { review: dir })).json();
    expect(got.script.scriptId).toBe("demo-video");
    expect(got.script.sections.length).toBeGreaterThan(0);

    const c = await S.createComment(dir, { anchor: { target: { kind: "decision", id: "d-001", scriptVersion: 2 } }, category: "other", body: "x" });
    expect((await call("frameback_get_comment", { review: dir, id: c.id })).json().target.id).toBe("d-001");
    expect(client.getInstructions()).toContain("frameback_get_script");
  });

  it("covers and post text (EP-004): open an asset review, see target/request/choice, chain the next version", async () => {
    const proj = path.join(tmp, "project");
    await fs.cp(ASSET_PROJECT, proj, { recursive: true });
    const piece = path.join(proj, "entregas", "reel-1-hook");
    // the v02 review exists (fixture): opening any of its files again is idempotent
    const again = (await call("frameback_open_asset", { file: path.join(piece, "ia_charla_reel-1-hook_cover-9x16_b_v02.jpg") })).json();
    expect(again).toMatchObject({ id: "ia_charla_reel-1-hook_cover-9x16_v02", created: false, previous: "ia_charla_reel-1-hook_cover-9x16_v01" });
    expect(again.asset).toContain("image-set cover-9x16 · variants a,b,c,d · no choice yet");

    const rv = (await call("frameback_get_review", { review: again.reviewDir })).json();
    expect(rv.asset).toBe(again.asset);
    expect(rv.choice ?? null).toBeNull();
    const withTarget = rv.comments.find((c: any) => c.target?.kind === "image");
    expect(withTarget.target).toMatchObject({ id: "cover-9x16" });
    expect(withTarget).toHaveProperty("request");

    await S.setChoice(again.reviewDir, "b");
    expect((await call("frameback_get_review", { review: again.reviewDir })).json().choice).toBe("b");
    expect((await call("frameback_list_reviews", { root: piece })).json().find((r: any) => r.id === again.id)).toMatchObject({ choice: "b", asset: expect.stringContaining("cover-9x16") });

    const c = await S.createComment(again.reviewDir, {
      anchor: { target: { kind: "image", id: "cover-9x16", variant: "b" }, region: { shape: "rect", x: 0.1, y: 0.1, w: 0.3, h: 0.2 } },
      category: "element", body: "more contrast", request: { kind: "variants", count: 3, basedOn: "b" },
    } as never);
    const got = (await call("frameback_get_review", { review: again.reviewDir })).json().comments.find((x: any) => x.id === c.id);
    expect(got).toMatchObject({ request: { kind: "variants", count: 3, basedOn: "b" }, requestText: "variants x3 based on b" });
    const md = (await call("frameback_export", { review: again.reviewDir })).content[0].text as string;
    expect(md).toContain("- Request: variants x3 based on b");
    expect(md).toContain("- Asset: image-set cover-9x16");

    // deliver v03: a new review chained to v02, carrying what is still open
    for (const l of ["a", "b"]) await fs.copyFile(path.join(piece, `ia_charla_reel-1-hook_cover-9x16_${l}_v02.jpg`), path.join(piece, `ia_charla_reel-1-hook_cover-9x16_${l}_v03.jpg`));
    const v3 = (await call("frameback_open_asset", { file: path.join(piece, "ia_charla_reel-1-hook_cover-9x16_a_v03.jpg") })).json();
    expect(v3).toMatchObject({ id: "ia_charla_reel-1-hook_cover-9x16_v03", created: true, previous: "ia_charla_reel-1-hook_cover-9x16_v02" });
    expect(v3.carried).toBeGreaterThan(0);
  });
});
