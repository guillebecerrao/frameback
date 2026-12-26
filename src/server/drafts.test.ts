/**
 * BL-164: review a low-resolution draft, approve it once, the full-quality render of the same montage reaches final/.
 * Attacks: nothing declared a draft may end in final/ or be published. Made-up names only (public repo).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { approveFinal, deliverFullRender, deliverFullRenderAt, FinalError, noteRenderOpened, type FinalOptions } from "./finals.js";
import { HashCache, openApproved } from "./publish/approved.js";
import { readDraftsState } from "./drafts.js";
import { projectAt } from "../core/project.js";
import { resolveTimeline } from "../core/timeline.js";
import * as S from "../core/store.js";

const PROJECT = "2026-12-20_demo_charla";
const DIR = "entregas/reel";
const DRAFT = `${DIR}/demo_charla_reel_v03.mp4`;
const FULL = `${DIR}/demo_charla_reel_v04.mp4`;
const FINAL = "final/reel/demo_charla_reel_final.mp4";
const tracks = [{ id: "cuts", label: "Cuts", kind: "segments", items: [{ id: "a", type: "range", start: 0, end: 4 }, { id: "b", type: "range", start: 4, end: 10 }] }];
const montage = { schemaVersion: 1, duration: 10, tracks, muted: [{ speaker: "guest", start: 2, end: 3 }] };

let tmp: string;
let proj: string;
const P = (rel: string) => path.join(proj, ...rel.split("/"));
const put = async (rel: string, data: string | object) => {
  await fs.mkdir(path.dirname(P(rel)), { recursive: true });
  await fs.writeFile(P(rel), typeof data === "string" ? data : JSON.stringify(data));
};
const sidecar = (rel: string) => rel.replace(/\.mp4$/, ".timeline.json");
const exists = (rel: string) => fs.lstat(P(rel)).then(() => true, () => false);
const dp = async () => (await projectAt(proj, PROJECT))!;
/** the draft is 540x960, the full render 1080x1920; both 10 s */
const sizes: Record<string, { duration: number; width: number; height: number } | null> = {};
const opts: FinalOptions = { probe: async (abs) => sizes[path.basename(abs)] ?? null };

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-drafts-"));
  proj = path.join(tmp, PROJECT);
  await put("proyecto.json", { schemaVersion: 1, kind: "frameback.project", name: "Demo" });
  await put(DRAFT, "low-res");
  await put(sidecar(DRAFT), { ...montage, quality: "draft" });
  await put(FULL, "full-res");
  await put(sidecar(FULL), { ...montage, renderOf: path.basename(DRAFT) });
  sizes[path.basename(DRAFT)] = { duration: 10, width: 540, height: 960 };
  sizes[path.basename(FULL)] = { duration: 10.04, width: 1080, height: 1920 };
  await S.openReview(P(DRAFT), { timeline: await resolveTimeline(P(DRAFT)) });
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const approveDraft = async (extra: Partial<Parameters<typeof approveFinal>[2]> = {}) => approveFinal(proj, await dp(), { file: DRAFT, principal: "owner", ...extra }, opts);
const deliver = async (file = FULL) => deliverFullRender(proj, await dp(), { file }, opts);
const code = (p: Promise<unknown>) => p.then(() => "ok", (e) => (e instanceof FinalError ? e.code : String(e)));
const reviewOf = (rel: string) => P(`${DIR}/review/${path.basename(rel, ".mp4")}`);

describe("approving a draft asks for the full-quality render (BL-164)", () => {
  it("writes nothing in final/ or the manifest, records the request with the montage", async () => {
    const manifest = await fs.readFile(P("proyecto.json"), "utf8");
    const preview = await approveDraft({ dryRun: true });
    expect(preview).toMatchObject({ dryRun: true, draft: true });
    const out = await approveDraft();
    expect(out).toMatchObject({ requested: true, piece: "reel", from: DRAFT });
    expect(await exists(FINAL)).toBe(false);
    expect(await fs.readFile(P("proyecto.json"), "utf8")).toBe(manifest);
    const req = (await readDraftsState(proj)).requests.reel;
    expect(req).toMatchObject({ file: DRAFT, principal: "owner", state: "requested", draft: { width: 540, height: 960 } });
    expect(req!.montage).toMatch(/^[0-9a-f]{64}$/);
    const events = await S.readEvents(reviewOf(DRAFT));
    expect(events.some((e) => e.type === "review.final_requested")).toBe(true);
  });

  it("is refused when the sidecar changed after the review, and never copies the draft", async () => {
    await put(sidecar(DRAFT), { ...montage, duration: 9 }); // also dropped quality: the frozen review still says draft
    expect(await code(approveDraft())).toBe("sidecar_changed");
    expect(await exists(FINAL)).toBe(false);
  });

  it("a draft is never copied, also when only the frozen review says so", async () => {
    await put(sidecar(DRAFT), { ...montage }); // quality removed after the review
    const r = await S.readReview(reviewOf(DRAFT));
    await S.refreezeTimelineDisplay(reviewOf(DRAFT), { expect: r.timeline!, display: {} }).catch(() => undefined);
    await code(approveDraft());
    expect(await exists(FINAL)).toBe(false);
  });
});

describe("delivering the full-quality render (BL-164)", () => {
  it("never makes it final by itself: it opens as the next review, ready for the owner", async () => {
    await approveDraft();
    const out = await deliver();
    expect(out).toMatchObject({ ready: true, draft: DRAFT, file: FULL });
    expect(out).not.toHaveProperty("final");
    expect(await exists(FINAL)).toBe(false);
    expect((await readDraftsState(proj)).requests.reel).toMatchObject({ state: "ready", readyFile: FULL });
    expect(await S.reviewExists(reviewOf(FULL))).toBe(true);
    expect((await S.readReview(reviewOf(FULL))).previous).toBe(path.basename(DRAFT, ".mp4"));
    expect((await S.readReview(reviewOf(DRAFT))).nextVideo).toContain(path.basename(FULL));
    expect((await S.readReview(reviewOf(DRAFT))).state).toBe("delivered");
    expect(await deliver()).toMatchObject({ ready: true }); // again: same answer
  });

  it("the owner approves it only after opening its review, with what was on screen", async () => {
    await approveDraft();
    await deliver();
    const preview = await approveFinal(proj, await dp(), { file: FULL, principal: "owner", dryRun: true }, opts);
    expect(preview).toMatchObject({ renderReady: { opened: false, piece: "reel", version: 4 } });
    // from a dialog, never opened: refused
    expect(await code(approveFinal(proj, await dp(), { file: FULL, principal: "owner", seen: (preview as { seen: string }).seen }, opts))).toBe("not_opened");
    expect(await code(approveFinal(proj, await dp(), { file: FULL, principal: "owner" }, opts))).toBe("not_opened");
    // the owner loads its own review (the server records it from the review bundle)
    await noteRenderOpened(P(FULL));
    const opened = await approveFinal(proj, await dp(), { file: FULL, principal: "owner", dryRun: true }, opts);
    expect(opened).toMatchObject({ renderReady: { opened: true } });
    const out = await approveFinal(proj, await dp(), { file: FULL, principal: "owner", seen: (opened as { seen: string }).seen }, opts);
    expect(out).toMatchObject({ final: { from: FULL } });
    expect(await fs.readFile(P(FINAL), "utf8")).toBe("full-res");
    expect((await readDraftsState(proj)).requests.reel).toMatchObject({ state: "delivered", deliveredFile: FULL });
    expect((await S.readEvents(reviewOf(DRAFT))).some((e) => e.type === "review.final_delivered")).toBe(true);
    expect(await code(deliver())).toBe("no_request"); // done once
  });

  it("the render's review keeps the draft's comments as they were: nothing re-opens", async () => {
    const d = reviewOf(DRAFT);
    const a = await S.createComment(d, { anchor: { time: { start: 1 } }, category: "cut", body: "tighten" });
    const b = await S.createComment(d, { anchor: { time: { start: 2 } }, category: "audio", body: "louder" });
    const c = await S.createComment(d, { anchor: { time: { start: 3 } }, category: "audio", action: "keep", priority: "must", body: "Do not mute Guest here.", request: { kind: "unmute", scope: "range", speaker: "guest", start: 2, end: 3 } });
    await S.updateCommentAgent(d, a.id, { status: "applied" });
    await S.setHumanStatus(d, a.id, "verified");
    await S.updateCommentAgent(d, b.id, { status: "applied" });
    await S.setHumanStatus(d, b.id, "resolved_by_human");
    await S.updateCommentAgent(d, c.id, { status: "applied" });
    await approveDraft({ acknowledgeOpen: true });
    await deliver();
    const carried = await S.listComments(reviewOf(FULL));
    const by = (body: string) => carried.find((x) => x.body === body);
    expect(by("tighten")?.human.status).toBe("verified");
    expect(by("louder")?.human.status).toBe("resolved_by_human");
    expect(by("Do not mute Guest here.")).toMatchObject({ human: { status: "open" }, agent: { status: "applied" } });
    expect(carried).toHaveLength(3);
  });

  it("a render changed after it was opened must be opened again", async () => {
    await approveDraft();
    await deliver();
    await noteRenderOpened(P(FULL));
    await put(FULL, "full-res-other");
    const now = await approveFinal(proj, await dp(), { file: FULL, principal: "owner", dryRun: true }, opts);
    expect(await code(approveFinal(proj, await dp(), { file: FULL, principal: "owner", seen: (now as { seen: string }).seen }, opts))).toBe("not_opened");
    expect(await exists(FINAL)).toBe(false);
  });

  it("refuses anything that does not prove to be the approved montage in high resolution", async () => {
    expect(await code(deliver())).toBe("no_request");
    await approveDraft();
    await put(sidecar(FULL), { ...montage, tracks: [{ ...tracks[0], items: [{ id: "a", type: "range", start: 0, end: 5 }] }], renderOf: path.basename(DRAFT) });
    expect(await code(deliver())).toBe("montage_differs");
    await put(sidecar(FULL), { ...montage, muted: [], renderOf: path.basename(DRAFT) });
    expect(await code(deliver())).toBe("montage_differs");
    await put(sidecar(FULL), { ...montage, renderOf: path.basename(DRAFT), quality: "draft" });
    expect(await code(deliver())).toBe("is_draft");
    await put(sidecar(FULL), { ...montage });
    expect(await code(deliver())).toBe("no_render_of");
    await put(sidecar(FULL), { ...montage, renderOf: path.basename(DRAFT) });
    sizes[path.basename(FULL)] = { duration: 10, width: 540, height: 960 };
    expect(await code(deliver())).toBe("not_higher");
    sizes[path.basename(FULL)] = { duration: 12, width: 1080, height: 1920 };
    expect(await code(deliver())).toBe("duration_differs");
    sizes[path.basename(FULL)] = null;
    expect(await code(deliver())).toBe("cannot_check");
    expect(await code(deliver(DRAFT))).toBe("is_draft"); // the draft itself
    for (const bad of ["..", "../reel/demo_charla_reel_v03.mp4", "sub\\demo_charla_reel_v03.mp4", "/etc/passwd"]) {
      await put(sidecar(FULL), { ...montage, renderOf: bad });
      sizes[path.basename(FULL)] = { duration: 10, width: 1080, height: 1920 };
      expect(["invalid_path", "no_request"], bad).toContain(await code(deliver()));
    }
    expect(await exists(FINAL)).toBe(false);
  });

  it("the agent delivers by the file's path (CLI / MCP)", async () => {
    await approveDraft();
    const out = await deliverFullRenderAt(P(FULL), opts);
    expect(out).toMatchObject({ ready: true, file: FULL });
    expect(await code(deliverFullRenderAt(path.join(tmp, "elsewhere.mp4"), opts))).toBe("template_required");
  });

  it("an older version cannot be the render of the draft", async () => {
    const OLD = `${DIR}/demo_charla_reel_v02.mp4`;
    await put(OLD, "old-full");
    await put(sidecar(OLD), { ...montage, renderOf: path.basename(DRAFT) });
    sizes[path.basename(OLD)] = { duration: 10, width: 1080, height: 1920 };
    await approveDraft();
    expect(await code(deliver(OLD))).toBe("not_newer");
    expect(await exists(FINAL)).toBe(false);
  });
});

describe("a final that comes from a draft is never published (BL-164)", () => {
  it("refuses to open it for publishing", async () => {
    // forged on disk: a final pointer whose source is a draft
    await put(FINAL, "low-res");
    const { createHash } = await import("node:crypto");
    const sha256 = createHash("sha256").update("low-res").digest("hex");
    await put("proyecto.json", { schemaVersion: 1, kind: "frameback.project", name: "Demo", finals: { reel: { video: { file: FINAL, from: DRAFT, at: "2026-12-20T10:00:00.000Z", sha256 } } } });
    const err = await openApproved(proj, await dp(), "reel", "video", new HashCache()).then(() => null, (e) => e);
    expect(err?.code).toBe("draft_final");
  });
});

const reload = async (rel: string) => S.refreezeSidecars(reviewOf(rel), { timeline: await resolveTimeline(P(rel)), reanchor: () => null });
const V07 = `${DIR}/demo_charla_reel_v07.mp4`;
const V05 = `${DIR}/demo_charla_reel_v05.mp4`;

describe("a draft stays a draft (BL-164 attack review)", () => {
  it("clearing quality and loading it never lands the draft in final/ nor makes it publishable", async () => {
    await put(sidecar(DRAFT), { ...montage }); // the agent drops quality
    expect(await code(approveDraft())).toBe("sidecar_changed");
    await reload(DRAFT); // the owner presses Load it
    const again = await approveDraft().catch((e) => e);
    expect(again?.requested ?? again?.code).toBeTruthy();
    expect(await exists(FINAL)).toBe(false);
    // and a final forged from it is not published
    const { createHash } = await import("node:crypto");
    await put(FINAL, "low-res");
    await put("proyecto.json", { schemaVersion: 1, kind: "frameback.project", name: "Demo", finals: { reel: { video: { file: FINAL, from: DRAFT, at: "2026-12-20T10:00:00.000Z", sha256: createHash("sha256").update("low-res").digest("hex") } } } });
    const err = await openApproved(proj, await dp(), "reel", "video", new HashCache()).then(() => null, (e) => e);
    expect(err?.code).toBe("draft_final");
  });

  it("a draft seen once by an approval stays one without its review", async () => {
    const LONE = `${DIR}/demo_charla_reel_v08.mp4`;
    await put(LONE, "lone-low");
    await put(sidecar(LONE), { ...montage, quality: " Draft " });
    expect(await code(approveFinal(proj, await dp(), { file: LONE, principal: "owner" }, opts))).toBe("draft_not_reviewed");
    await put(sidecar(LONE), { ...montage });
    expect(await code(approveFinal(proj, await dp(), { file: LONE, principal: "owner" }, opts))).toBe("draft_not_reviewed");
    expect(await exists(FINAL)).toBe(false);
  });

  it("quality counts in any case", async () => {
    await put(sidecar(DRAFT), { ...montage, quality: "DRAFT" });
    await reload(DRAFT);
    expect(await approveDraft()).toMatchObject({ requested: true });
  });
});

describe("one request per piece (BL-164 attack review)", () => {
  it("approving another version cancels the open request; the old render is refused", async () => {
    await approveDraft();
    await put(V07, "full-v07");
    sizes[path.basename(V07)] = { duration: 10, width: 1080, height: 1920 };
    await approveFinal(proj, await dp(), { file: V07, principal: "owner" }, opts);
    expect((await readDraftsState(proj)).requests.reel).toMatchObject({ state: "cancelled", cancelledBy: V07 });
    expect((await S.readEvents(reviewOf(DRAFT))).some((e) => e.type === "review.final_request_cancelled")).toBe(true);
    expect(await code(deliver())).toBe("no_request");
    expect(await fs.readFile(P(FINAL), "utf8")).toBe("full-v07");
  });

  it("approving a later draft replaces the earlier request", async () => {
    await approveDraft();
    await put(V05, "low-v05");
    await put(sidecar(V05), { ...montage, quality: "draft" });
    sizes[path.basename(V05)] = { duration: 10, width: 540, height: 960 };
    await S.openReview(P(V05), { timeline: await resolveTimeline(P(V05)) });
    await approveFinal(proj, await dp(), { file: V05, principal: "owner" }, opts);
    expect(await code(deliver())).toBe("no_request"); // v04 renders v03
    expect(await exists(FINAL)).toBe(false);
  });

  it("delivers when the draft moved to anteriores/ with its review", async () => {
    await approveDraft();
    const OLD = `${DIR}/anteriores`;
    await fs.mkdir(P(OLD), { recursive: true });
    for (const f of [path.basename(DRAFT), path.basename(sidecar(DRAFT))]) await fs.rename(P(`${DIR}/${f}`), P(`${OLD}/${f}`));
    await fs.mkdir(P(`${OLD}/review`), { recursive: true });
    await fs.rename(reviewOf(DRAFT), P(`${OLD}/review/${path.basename(DRAFT, ".mp4")}`));
    expect(await deliver()).toMatchObject({ ready: true, file: FULL });
  });

});

describe("undeclared low resolution (BL-164)", () => {
  it("warns when a version has fewer pixels than an earlier one", async () => {
    await put(V05, "small-v05");
    await put(sidecar(V05), { ...montage });
    sizes[path.basename(V05)] = { duration: 10, width: 540, height: 960 };
    const preview = await approveFinal(proj, await dp(), { file: V05, principal: "owner", dryRun: true }, opts);
    expect(preview).toMatchObject({ smallerThan: { file: FULL, width: 1080, height: 1920 } });
  });
});

describe("a delivery racing an approval (BL-164 attack review)", () => {
  it("an approval made while the render is measured wins: nothing of the render is copied", async () => {
    await approveDraft();
    await put(V07, "full-v07");
    sizes[path.basename(V07)] = { duration: 10, width: 1080, height: 1920 };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let measuring!: () => void;
    const started = new Promise<void>((r) => (measuring = r));
    const slow: FinalOptions = { probe: async (abs) => { if (abs.endsWith(path.basename(FULL))) { measuring(); await gate; } return sizes[path.basename(abs)] ?? null; } };
    const delivery = code(deliverFullRender(proj, await dp(), { file: FULL }, slow));
    await started;
    await approveFinal(proj, await dp(), { file: V07, principal: "owner" }, opts);
    release();
    expect(await delivery).toBe("no_request");
    expect(await fs.readFile(P(FINAL), "utf8")).toBe("full-v07");
    expect(await S.reviewExists(reviewOf(FULL))).toBe(false); // nothing opened for it either
    expect((await readDraftsState(proj)).requests.reel).toMatchObject({ state: "cancelled", cancelledBy: V07 });
  });
});

describe("an unknown quality is warned about, never refused (BL-164)", () => {
  it("normalises spaces and invisible characters; warns on anything else", async () => {
    const { qualityWarning, isDraftTimeline } = await import("../core/drafts.js");
    expect(isDraftTimeline({ quality: "dr\u200baft" })).toBe(true);
    expect(isDraftTimeline({ quality: "\u00a0Draft\ufeff " })).toBe(true);
    expect(qualityWarning("draft")).toBeNull();
    expect(qualityWarning(" FULL ")).toBeNull();
    expect(qualityWarning(undefined)).toBeNull();
    for (const q of [["draft"], "borrador", "low", 3]) expect(qualityWarning(q), JSON.stringify(q)).toMatch(/quality/);
    // the sidecar still loads, with the warning
    await put(sidecar(FULL), { ...montage, quality: ["draft"], renderOf: path.basename(DRAFT) });
    const tl = await resolveTimeline(P(FULL));
    expect(tl?.warnings.some((w) => w.includes("quality"))).toBe(true);
    await put(sidecar(FULL), { ...montage, quality: "borrador" });
    const preview = await approveFinal(proj, await dp(), { file: FULL, principal: "owner", dryRun: true }, opts);
    expect(preview).toMatchObject({ qualityWarning: expect.stringContaining("borrador") });
  });
});
