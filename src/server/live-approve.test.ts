/** BL-169 C4: the owner approves a live version; the full-quality render is checked and approved as after a draft. */
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findBinary } from "../core/probe.js";
import { listComments, readReview, setReviewState } from "../core/store.js";
import { deliverFullRenderAt } from "./finals.js";
import { startServer, type RunningServer } from "./index.js";

const ffmpeg = await findBinary("ffmpeg");
const STEM = "topic_talk_yt_16x9";

describe.skipIf(!ffmpeg || process.platform === "win32")("approving a live version", () => {
  let tmp: string;
  let proj: string;
  let yt: string;
  let srv: RunningServer;

  const write = (file: string, value: unknown) => fs.writeFile(file, JSON.stringify(value));
  const api = async (url: string, body?: unknown) => {
    const res = await fetch(`${srv.url}${url}`, body === undefined ? { redirect: "manual" } : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, location: res.headers.get("location"), body: (await res.json().catch(() => null)) as any };
  };
  const approve = (file: string, extra: Record<string, unknown> = {}) => api("/api/project/final", { path: "proj", file, ...extra });
  const sidecar = (video: string, extra: Record<string, unknown> = {}, cutEnd = 112) => ({
    schemaVersion: 1, video, duration: 12, origin: "producer",
    tracks: [{ id: "cuts", label: "Cuts", kind: "segments", items: [{ id: "c1", type: "cut", start: 0, end: 12, source: { name: "full", start: 100, end: cutEnd } }] }],
    ...extra,
  });
  const manifest = {
    version: 1, duration: 12, fps: 10, size: [160, 90], sources: { camA: { path: "cam.mp4" } },
    layers: [{ kind: "video", source: "camA", start: 0, end: 12, srcStart: 0, box: [0, 0, 160, 90] }],
  };
  const live = `entregas/yt/${STEM}_v04.round`;
  /** a render of v05: `-t` seconds at `size`, with the sidecar given */
  async function render(n: number, opts: { size?: string; seconds?: number; extra?: Record<string, unknown>; cutEnd?: number } = {}) {
    const file = path.join(yt, `${STEM}_v${String(n).padStart(2, "0")}.mp4`);
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=s=${opts.size ?? "320x180"}:r=10:d=${opts.seconds ?? 12}`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", file]);
    await write(file.replace(".mp4", ".timeline.json"), sidecar(path.basename(file), { renderOf: `${STEM}_v04.round`, ...opts.extra }, opts.cutEnd));
    return file;
  }
  const refusal = (file: string) => deliverFullRenderAt(file).then(() => "delivered", (e) => (e as { code: string }).code);

  beforeAll(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-approve-")));
    proj = path.join(tmp, "proj");
    yt = path.join(proj, "entregas", "yt");
    const dir = path.join(yt, `${STEM}_v04.round`);
    await fs.mkdir(dir, { recursive: true });
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=10:d=12", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(dir, "cam.mp4")]);
    await write(path.join(dir, "manifest.json"), manifest);
    await write(path.join(yt, `${STEM}_v04.timeline.json`), sidecar(`${STEM}_v04.round`));
    await write(path.join(proj, "proyecto.json"), { kind: "frameback.project", schemaVersion: 1, name: "Proj", pieces: [{ id: "yt" }] });
    srv = await startServer({ port: 0, serveWeb: false, root: tmp, liveTrial: true });
  }, 120_000);
  afterAll(async () => {
    await srv?.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("says in /api/health what it supports, and nothing about its projects", async () => {
    const health = (await api("/api/health")).body;
    expect(health.supports).toEqual(["live", "live.approve", "live.options", "live.audio-tracks", "live.track-volume"]);
    expect(JSON.stringify(health)).not.toContain(tmp);
    const plain = await startServer({ port: 0, serveWeb: false, root: tmp });
    try {
      expect(await (await fetch(`${plain.url}/api/health`)).json()).not.toHaveProperty("supports");
    } finally {
      await plain.close();
    }
  });

  it("asks for the render, and only an owner with open comments accepted", async () => {
    const opened = await api(`/api/live/review?dir=${encodeURIComponent(`proj/${live}`)}`, {});
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    const rid = opened.body.rid as string;
    const made = await api(`/api/reviews/${rid}/comments`, { comment: { body: "look here", anchor: { time: { start: 3 } }, category: "cut" } });
    expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);

    const dry = await approve(live, { dryRun: true });
    expect(dry.body, JSON.stringify(dry.body)).toMatchObject({ draft: true, from: live, openComments: 1, to: `final/yt/${STEM}_final.mp4` });
    expect((await approve(live)).body.code).toBe("open_comments");
    const done = await approve(live, { acknowledgeOpen: true, seen: dry.body.seen });
    expect(done.body, JSON.stringify(done.body)).toMatchObject({ requested: true, from: live });
    // nothing is final, and the review is told
    await expect(fs.stat(path.join(proj, "final"))).rejects.toThrow();
    const events = await fs.readFile(path.join(yt, "review", `${STEM}_v04`, "events.ndjson"), "utf8");
    expect(events).toContain("review.final_requested");
  }, 60_000);

  it("refuses a render that is not that montage, not as long or not larger, and leaves the request open", async () => {
    expect(await refusal(await render(3))).toBe("not_newer");
    expect(await refusal(await render(5, { size: "160x90" }))).toBe("not_higher");
    expect(await refusal(await render(5, { seconds: 11 }))).toBe("duration_differs");
    expect(await refusal(await render(5, { cutEnd: 111 }))).toBe("montage_differs");
    const file = path.join(yt, `${STEM}_v04.round`, "manifest.json");
    await write(file, { ...manifest, layers: [{ ...manifest.layers[0], srcStart: 0.5, end: 11.5 }] });
    expect(await refusal(await render(5))).toBe("montage_differs");
    // a box or a proxy is not another montage
    await write(file, { ...manifest, layers: [{ ...manifest.layers[0], box: [0, 0, 80, 90] }] });
  }, 60_000);

  it("opens the good render for the owner with the comments, and never approves it by itself", async () => {
    const file = await render(5);
    const out = await deliverFullRenderAt(file);
    expect(out).toMatchObject({ ready: true, draft: live });
    const dir = path.join(yt, "review", `${STEM}_v05`);
    expect((await listComments(dir)).map((c) => [c.body, c.human.status])).toEqual([["look here", "open"]]);
    expect(await readReview(path.join(yt, "review", `${STEM}_v04`))).toMatchObject({ state: "delivered" });
    await expect(fs.stat(path.join(proj, "final"))).rejects.toThrow();

    const rel = `entregas/yt/${STEM}_v05.mp4`;
    const dry = await approve(rel, { dryRun: true });
    expect(dry.body.renderReady).toMatchObject({ draft: live, opened: false });
    expect((await approve(rel, { acknowledgeOpen: true, seen: dry.body.seen })).body.code).toBe("not_opened");
    // the owner gets there from the live version, by the "new version" link
    const before = srv.registry.list().find((e) => e.videoPath.endsWith("_v04.round"))!.rid;
    const go = await api(`/media/${before}/next`);
    expect(go.status).toBe(302);
    const rid = new URL(go.location!, srv.url).searchParams.get("r")!;
    expect((await api(`/api/reviews/${rid}`)).status).toBe(200);
    const fin = await approve(rel, { acknowledgeOpen: true, seen: (await approve(rel, { dryRun: true })).body.seen });
    expect(fin.body.final, JSON.stringify(fin.body)).toMatchObject({ file: `final/yt/${STEM}_final.mp4`, from: rel });
  }, 60_000);

  it("announces a newer live version on the one being looked at, without going there by itself", async () => {
    const v06 = path.join(yt, `${STEM}_v06.round`);
    await fs.cp(path.join(yt, `${STEM}_v04.round`), v06, { recursive: true });
    await setReviewState(path.join(yt, "review", `${STEM}_v05`), "delivered", { nextVideo: v06, force: false }).catch(() => setReviewState(path.join(yt, "review", `${STEM}_v05`), "delivered", { nextVideo: v06, force: true }));
    const rid = srv.registry.list().find((e) => e.videoPath.endsWith("_v05.mp4"))!.rid;
    expect((await api(`/api/reviews/${rid}`)).body.next?.name).toBe(`${STEM}_v06.round`);
    const go = await api(`/media/${rid}/next`);
    expect(go.status).toBe(302);
    expect(go.location).toContain("_v06");
  }, 60_000);
});
