/** BL-170: the checkboxes of a live version: manifest, composition, the owner's choice and what follows it. */
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { findBinary } from "../core/probe.js";
import { readEvents, readOptionsState, optionValues } from "../core/store.js";
import { deliverFullRenderAt } from "./finals.js";
import { startServer, type RunningServer } from "./index.js";
import { montageOfRound, parseManifest, withOptions } from "./live.js";

const ffmpeg = await findBinary("ffmpeg");
const STEM = "topic_talk_yt_16x9";

describe.skipIf(!ffmpeg || process.platform === "win32")("options of a live version", () => {
  let tmp: string;
  let proj: string;
  let srv: RunningServer;

  const video = { kind: "video", source: "a", start: 0, end: 6, srcStart: 0, box: [0, 0, 160, 90] };
  const card = { kind: "image", id: "pill-1", path: "card.png", start: 0, end: 6, box: [8, 8, 40, 20], z: 2, group: "pill" };
  const option = { id: "pill", label: "Chapter pill", groups: ["pill"], default: true };
  const manifest = (extra: Record<string, unknown> = {}) => ({ version: 1, duration: 6, fps: 10, size: [160, 90], sources: { a: { path: "cam.mp4" } }, layers: [video, card], options: [option], ...extra });
  const dirOf = (n: number) => path.join(proj, `${STEM}_v0${n}.round`);
  async function version(n: number, m: unknown = manifest()) {
    await fs.mkdir(dirOf(n), { recursive: true });
    for (const f of ["cam.mp4", "card.png"]) await fs.copyFile(path.join(tmp, f), path.join(dirOf(n), f));
    await fs.writeFile(path.join(dirOf(n), "manifest.json"), JSON.stringify(m));
  }
  const api = async (url: string, body?: unknown) => {
    const res = await fetch(`${srv.url}${url}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  const open = (n: number) => api(`/api/live/review?dir=${encodeURIComponent(`proj/${STEM}_v0${n}.round`)}`, {});
  const reviewOf = (n: number) => path.join(proj, "review", `${STEM}_v0${n}`);

  beforeAll(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-options-")));
    proj = path.join(tmp, "proj");
    const run = (...a: string[]) => execFileSync(ffmpeg!, ["-v", "error", "-y", ...a]);
    run("-f", "lavfi", "-i", "color=c=blue:s=160x90:r=10:d=6", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", path.join(tmp, "cam.mp4"));
    run("-f", "lavfi", "-i", "color=c=red:s=40x20,format=rgba", "-frames:v", "1", path.join(tmp, "card.png"));
    await version(1);
    srv = await startServer({ port: 0, serveWeb: false, root: tmp, liveTrial: true });
  }, 60_000);
  afterAll(async () => {
    await srv?.close();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("refuses a manifest whose options are not sound", async () => {
    const bad: [unknown, RegExp][] = [
      [{ options: [{ ...option, groups: ["nope"] }] }, /no layer carries/],
      [{ options: [option, { ...option }] }, /unique|already belongs/],
      [{ options: [option, { ...option, id: "other" }] }, /already belongs/],
      [{ options: [{ ...option, label: "x".repeat(81) }] }, /label/],
      [{ options: [{ ...option, default: "yes" }] }, /default/],
      [{ options: Array.from({ length: 17 }, (_, i) => ({ ...option, id: `o${i}` })) }, /at most 16/],
      [{ layers: [video, { ...card, group: "a b" }] }, /group must be/],
    ];
    for (const [extra, why] of bad) await expect(parseManifest(manifest(extra as Record<string, unknown>), dirOf(1))).rejects.toThrow(why);
    // without options it is what it was: nothing new in the round nor in its montage
    const plain = await parseManifest(manifest({ options: undefined, layers: [video] }), dirOf(1));
    expect(plain.options).toBeUndefined();
    expect(withOptions(plain, { pill: false })).toBe(plain);
  });

  it("composes without the layers of an option that is off, under its own fingerprint", async () => {
    const round = await parseManifest(manifest(), dirOf(1));
    expect(withOptions(round, { pill: true })).toBe(round);
    const off = withOptions(round, { pill: false });
    expect(off.layers.map((l) => l.kind)).toEqual(["video"]);
    expect(off.fp).not.toBe(round.fp);
    expect(montageOfRound(round)).not.toBe(montageOfRound(await parseManifest(manifest({ layers: [video, { ...card, group: "other" }], options: [{ ...option, groups: ["other"] }] }), dirOf(1))));
  });

  it("keeps the owner's choice with the review, tells it as an event, and plays it", async () => {
    const opened = await open(1);
    expect(opened.body.options, JSON.stringify(opened.body)).toEqual([{ id: "pill", label: "Chapter pill", value: true }]);
    const rid = opened.body.rid as string;
    const off = await api(`/api/reviews/${rid}/options`, { id: "pill", value: false });
    expect(off.body.options, JSON.stringify(off.body)).toEqual([{ id: "pill", label: "Chapter pill", value: false }]);
    expect(off.body.fp).not.toBe(opened.body.fp);
    // the segment of that choice composes
    const seg = await fetch(`${srv.url}${off.body.playlist.replace("VIEWER", "ab".repeat(8)).replace("index.m3u8", "0.ts")}`);
    expect(seg.status).toBe(200);
    expect((await api(`/api/reviews/${rid}`)).body.live).toMatchObject({ fp: off.body.fp, options: [{ value: false }] });
    expect(optionValues(await readOptionsState(reviewOf(1)))).toEqual({ pill: false });
    expect((await readEvents(reviewOf(1))).filter((e) => e.type === "review.options_changed").map((e) => e.data)).toEqual([{ options: { pill: false } }]);
    // the manifest is not written
    expect(JSON.parse(await fs.readFile(path.join(dirOf(1), "manifest.json"), "utf8"))).toEqual(manifest());
    expect((await api(`/api/reviews/${rid}/options`, { id: "nope", value: true })).status).toBe(400);
    expect((await api(`/api/reviews/${rid}/options`, { id: "pill", value: "no" })).status).toBe(400);
  }, 60_000);

  it("keeps the choice on the next version, and a new option takes its default", async () => {
    const subs = { kind: "image", id: "sub-1", path: "card.png", start: 0, end: 6, box: [60, 60, 40, 20], z: 3, group: "subs" };
    await version(2, manifest({ layers: [video, card, subs], options: [option, { id: "subs", label: "Subtitles", groups: ["subs"], default: false }] }));
    const opened = await open(2);
    expect(opened.body.options.map((o: any) => [o.id, o.value])).toEqual([["pill", false], ["subs", false]]);
  }, 60_000);

  it("is told by the CLI and the watch line", async () => {
    const cli = (...a: string[]) => execFileSync(process.execPath, ["--import", "tsx", path.resolve("src/cli/index.ts"), ...a], { encoding: "utf8" });
    expect(JSON.parse(cli("list", reviewOf(1), "--json")).options).toEqual({ pill: false });
    expect(cli("list", reviewOf(1))).toContain("options: pill=off");
    const event = (await readEvents(reviewOf(1))).find((e) => e.type === "review.options_changed")!;
    const { formatEventText } = await import("../cli/format.js");
    expect(formatEventText(event, reviewOf(1))).toContain("pill=off");
  }, 60_000);

  it("is approved with the choice, and the render must declare it", async () => {
    await fs.writeFile(path.join(proj, "proyecto.json"), JSON.stringify({ kind: "frameback.project", schemaVersion: 1, name: "Proj", pieces: [{ id: "yt" }] }));
    const yt = path.join(proj, "entregas", "yt");
    await fs.mkdir(yt, { recursive: true });
    await fs.cp(dirOf(1), path.join(yt, `${STEM}_v03.round`), { recursive: true });
    // ids that every object inherits are options like any other (H2)
    const inherited = ["constructor", "toString"].map((id) => ({ id, label: id, groups: [id], default: true }));
    await fs.writeFile(path.join(yt, `${STEM}_v03.round`, "manifest.json"), JSON.stringify(manifest({ layers: [video, card, ...inherited.map((o, i) => ({ ...card, id: `x${i}`, group: o.id }))], options: [option, ...inherited] })));
    const opened = await api(`/api/live/review?dir=${encodeURIComponent(`proj/entregas/yt/${STEM}_v03.round`)}`, {});
    await api(`/api/reviews/${opened.body.rid}/options`, { id: "pill", value: false });
    const file = `entregas/yt/${STEM}_v03.round`;
    const dry = await api("/api/project/final", { path: "proj", file, dryRun: true });
    const done = await api("/api/project/final", { path: "proj", file, seen: dry.body.seen });
    expect(done.body, JSON.stringify(done.body)).toMatchObject({ requested: true });
    const events = await readEvents(path.join(yt, "review", `${STEM}_v03`));
    expect(events.find((e) => e.type === "review.final_requested")!.data!.options).toStrictEqual({ pill: false, constructor: true, toString: true });

    const render = path.join(yt, `${STEM}_v04.mp4`);
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=10:d=6", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", render]);
    const deliver = async (options?: Record<string, boolean>) => {
      await fs.writeFile(render.replace(".mp4", ".timeline.json"), JSON.stringify({ schemaVersion: 1, video: path.basename(render), duration: 6, tracks: [], renderOf: `${STEM}_v03.round`, ...(options ? { options } : {}) }));
      return deliverFullRenderAt(render).then(() => "delivered", (e) => (e as { code: string }).code);
    };
    expect(await deliver()).toBe("options_differ");
    expect(await deliver({ pill: true })).toBe("options_differ");
    expect(await deliver({ pill: false })).toBe("options_differ"); // the inherited ids are missing
    expect(await deliver({ pill: false, constructor: true, toString: true })).toBe("delivered");
  }, 60_000);

  it("is not approved when its manifest or a checkbox changed after the owner looked", async () => {
    const yt = path.join(proj, "entregas", "yt");
    const dir = path.join(yt, `${STEM}_v05.round`);
    await fs.cp(dirOf(1), dir, { recursive: true });
    const file = `entregas/yt/${STEM}_v05.round`;
    const target = path.join(dir, "manifest.json");
    const shown = JSON.stringify(manifest({ layers: [video, card], options: [option] }));
    const other = JSON.stringify(manifest({ layers: [{ ...video, end: 3 }, card], options: [option] }));
    await fs.writeFile(target, shown);
    const opened = await api(`/api/live/review?dir=${encodeURIComponent(`proj/${file}`)}`, {});
    const approve = (seen: string) => api("/api/project/final", { path: "proj", file, seen, acknowledgeOpen: true });
    const look = async () => (await api("/api/project/final", { path: "proj", file, dryRun: true })).body.seen as string;

    // a checkbox toggled after the dryRun: what would be frozen is not what was looked at
    let seen = await look();
    await api(`/api/reviews/${opened.body.rid}/options`, { id: "pill", value: !opened.body.options[0].value });
    expect((await approve(seen)).body.code).toBe("file_changed");

    // the manifest rewritten just as it is read for the approval
    seen = await look();
    const read = fs.readFile.bind(fs);
    let swapped = false;
    const spy = vi.spyOn(fs, "readFile").mockImplementation((async (...args: Parameters<typeof fs.readFile>) => {
      if (!swapped && String(args[0]) === (await fs.realpath(target))) {
        swapped = true;
        await fs.writeFile(target, other);
      }
      return read(...args);
    }) as typeof fs.readFile);
    try {
      expect((await approve(seen)).body.code).toBe("file_changed");
      expect(swapped).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect((await approve(await look())).body).toMatchObject({ requested: true });
  }, 60_000);

  it("is not for a reviewer", async () => {
    const { mayCall } = await import("./capabilities.js");
    expect(mayCall("reviewer", "POST", `/api/reviews/${STEM}_v01/options`)).toBe(false);
    expect(mayCall("owner", "POST", `/api/reviews/${STEM}_v01/options`)).toBe(true);
  });
});
