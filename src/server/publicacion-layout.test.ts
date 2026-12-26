/**
 * BL-104 — assets in `entregas/<piece>/publicacion/<artifact>/` (+ `anteriores/publicacion/<artifact>/`): classified,
 * listed, packaged, opened for review, approved as final next to the video and pointed at by asset requests. The old
 * layout (assets next to the video) keeps working. Generic names only (public repo).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createApp } from "./app.js";
import { Registry } from "./registry.js";
import { checkAssetPointers } from "./requests.js";
import { ASSET_PROJECT } from "../core/__fixtures__/assets/index.js";
import { DEFAULT_LAYOUT, classify, listShowcaseDirs, locateShowcaseDir, publicationDirs, pieceSearchDirs } from "../core/project.js";
import { isReviewableAsset } from "../core/assets.js";
import { chainContext } from "../core/chain.js";
import type { DiscoveredProject } from "../core/index.js";

const PROJECT = "2026-11-22_ia_charla";
const PIECE = "reel-1-hook";
const D = `entregas/${PIECE}`;
const COVER = (v: string, l: string, ext = "jpg") => `ia_charla_${PIECE}_cover-9x16_${l}_${v}.${ext}`;

let tmp: string;
let root: string;
let proj: string;
const closers: (() => Promise<void> | void)[] = [];
const P = (rel: string) => path.join(proj, ...rel.split("/"));
async function mv(from: string, to: string) {
  await fs.mkdir(path.dirname(P(to)), { recursive: true });
  await fs.rename(P(from), P(to));
}
/** Moves the fixture (old layout: assets next to the video) into the BL-104 tree. */
async function toNewLayout() {
  for (const [l, ext] of [["a", "jpg"], ["b", "jpg"], ["c", "png"]] as const) await mv(`${D}/${COVER("v02", l, ext)}`, `${D}/publicacion/cover-9x16/${COVER("v02", l, ext)}`);
  await mv(`${D}/review/ia_charla_${PIECE}_cover-9x16_v02`, `${D}/publicacion/cover-9x16/review/ia_charla_${PIECE}_cover-9x16_v02`);
  await mv(`${D}/ia_charla_${PIECE}_cover-4x5_v01.jpg`, `${D}/publicacion/cover-4x5/ia_charla_${PIECE}_cover-4x5_v01.jpg`);
  await mv(`${D}/ia_charla_${PIECE}_post_v01.md`, `${D}/publicacion/post/ia_charla_${PIECE}_post_v01.md`);
  await mv(`${D}/review/ia_charla_${PIECE}_post_v01`, `${D}/publicacion/post/review/ia_charla_${PIECE}_post_v01`);
  for (const l of ["a", "b"]) await mv(`${D}/anteriores/${COVER("v01", l)}`, `${D}/anteriores/publicacion/cover-9x16/${COVER("v01", l)}`);
  await mv(`${D}/anteriores/review/ia_charla_${PIECE}_cover-9x16_v01`, `${D}/anteriores/publicacion/cover-9x16/review/ia_charla_${PIECE}_cover-9x16_v01`);
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-publicacion-"));
  root = path.join(tmp, "root");
  proj = path.join(root, PROJECT);
  await fs.cp(ASSET_PROJECT, proj, { recursive: true });
});
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  await fs.rm(tmp, { recursive: true, force: true });
});

async function api(method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const app = createApp({ registry: new Registry(), root });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => (server.close(() => r()), server.closeAllConnections())));
  const port = (server.address() as AddressInfo).port;
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({ host: "127.0.0.1", port, path: p, method, headers: { Host: `127.0.0.1:${port}`, ...(data ? { "Content-Type": "application/json" } : {}) } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        let json: unknown = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* not json */ }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

describe("classify and locate (BL-104)", () => {
  const L = DEFAULT_LAYOUT;
  it("a file of the artifact in publicacion/<artifact>/ is current; in anteriores/publicacion/<artifact>/ is previous", () => {
    const c = classify(`${D}/publicacion/cover-9x16/${COVER("v02", "a")}`);
    expect(c.class).toBe("current");
    expect(c.showcase?.artifact).toBe("cover-9x16");
    expect(classify(`${D}/anteriores/publicacion/cover-9x16/${COVER("v01", "a")}`).class).toBe("previous");
  });
  it("old layout (asset next to the video, or flat in anteriores/) keeps classifying", () => {
    expect(classify(`${D}/${COVER("v02", "a")}`).class).toBe("current");
    expect(classify(`${D}/anteriores/${COVER("v01", "a")}`).class).toBe("previous");
  });
  it("the wrong artifact folder, a video there and strays in publicacion/ are unclassified with a reason", () => {
    const wrong = classify(`${D}/publicacion/thumb-16x9/${COVER("v02", "a")}`);
    expect(wrong.class).toBe("unclassified");
    expect(wrong.reason).toContain(`${D}/publicacion/cover-9x16/`);
    expect(classify(`${D}/publicacion/cover-9x16/ia_charla_${PIECE}_v02.mp4`).class).toBe("unclassified");
    expect(classify(`${D}/publicacion/${COVER("v02", "a")}`).class).toBe("unclassified");
    expect(classify(`${D}/publicacion/cover-9x16/notes/x.jpg`).class).toBe("unclassified");
  });
  it("a final never sits in publicacion/", () => {
    expect(classify(`${D}/publicacion/cover-9x16/ia_charla_${PIECE}_cover-9x16_final.jpg`).class).toBe("unclassified");
  });
  it("review dirs under publicacion/ are hidden; the folders themselves are navigation", () => {
    expect(classify(`${D}/publicacion/cover-9x16/review/x/review.json`).class).toBe("hidden");
    expect(classify(`${D}/publicacion`).class).toBe("other");
    expect(classify(`${D}/publicacion/cover-9x16`).class).toBe("other");
    expect(locateShowcaseDir(`${D}/anteriores/publicacion/post`, L)).toMatchObject({ area: "previous", piece: PIECE, artifact: "post" });
    expect(locateShowcaseDir(`${D}/publicacion/nope`, L)).toBeNull();
  });
  it("isReviewableAsset accepts the new folders; helpers resolve them", () => {
    expect(isReviewableAsset(`${D}/publicacion/cover-9x16/${COVER("v02", "a")}`)).toBe(true);
    expect(isReviewableAsset(`${D}/anteriores/publicacion/cover-9x16/${COVER("v01", "a")}`)).toBe(true);
    const pub = publicationDirs(L, PIECE);
    expect(pub.current["thumb-16x9"]).toBe(`${D}/publicacion/thumb-16x9`);
    expect(pub.previous.post).toBe(`${D}/anteriores/publicacion/post`);
    expect(pieceSearchDirs(L, PIECE, "post")).toEqual([D, `${D}/anteriores`, `${D}/publicacion/post`, `${D}/anteriores/publicacion/post`, "entregas", "entregas/anteriores"]);
  });
});

describe("with the project in the new layout", () => {
  beforeEach(toNewLayout);

  it("listShowcaseDirs lists the folders that exist", async () => {
    const dirs = (await listShowcaseDirs(proj, DEFAULT_LAYOUT)).map((d) => d.dir);
    expect(dirs).toContain(`${D}/publicacion/cover-9x16`);
    expect(dirs).toContain(`${D}/publicacion/post`);
    expect(dirs).toContain(`${D}/anteriores/publicacion/cover-9x16`);
    expect(dirs).not.toContain(`${D}/publicacion/thumb-16x9`);
  });

  it("the project view shows current and previous assets, none unclassified, and the reviews found there", async () => {
    const r = await api("GET", `/api/project?path=${encodeURIComponent(PROJECT)}`);
    expect(r.status).toBe(200);
    const piece = r.json.pieces.find((p: { id: string }) => p.id === PIECE);
    const art = (k: string) => piece.artifacts.find((a: { artifact: string }) => a.artifact === k);
    expect(art("cover-9x16").current.map((f: { name: string }) => f.name)).toEqual([COVER("v02", "a"), COVER("v02", "b"), COVER("v02", "c", "png")]);
    expect(art("cover-9x16").previous).toHaveLength(2);
    expect(art("cover-4x5").current).toHaveLength(1);
    expect(art("post").current).toHaveLength(1);
    expect(r.json.unclassified).toEqual([]);
    const cover = r.json.reviewables.find((x: { file: string }) => x.file === `${D}/publicacion/cover-9x16/${COVER("v02", "a")}`);
    expect(cover.review).toBeTruthy();
    expect(cover.subject).toBe("image-set");
    expect(r.json.reviewables.some((x: { subject?: string; review: unknown }) => x.subject === "post" && x.review)).toBe(true);
  });

  it("Files lists the artifact folder and flags its images as reviewable", async () => {
    const r = await api("GET", `/api/project/files?path=${encodeURIComponent(PROJECT)}&dir=${encodeURIComponent(`${D}/publicacion/cover-9x16`)}`);
    expect(r.status).toBe(200);
    const names = r.json.entries.map((e: { name: string; reviewable?: boolean }) => e.name);
    expect(names).toContain(COVER("v02", "a"));
    expect(r.json.entries.find((e: { name: string }) => e.name === COVER("v02", "a")).reviewable).toBe(true);
    const root = await api("GET", `/api/project/files?path=${encodeURIComponent(PROJECT)}&dir=${encodeURIComponent(`${D}/publicacion`)}`);
    expect(root.status).toBe(200);
  });

  it("the publishing package reads the current set and its review from publicacion/", async () => {
    const r = await api("GET", `/api/project/package?path=${encodeURIComponent(PROJECT)}&piece=${PIECE}`);
    expect(r.status).toBe(200);
    const els = r.json.pieces[0].elements;
    const cover = els.find((e: { key: string }) => e.key === "cover-9x16");
    expect(cover.variants).toEqual(["a", "b", "c"]);
    expect(cover.review.state).not.toBeNull();
    expect(els.find((e: { key: string }) => e.key === "cover-4x5").status).toBe("in-review");
    expect(els.find((e: { key: string }) => e.key === "post").review.state).not.toBeNull();
  });

  it("open-review opens a cover of publicacion/ and its review lands next to the files", async () => {
    const file = `${D}/publicacion/cover-4x5/ia_charla_${PIECE}_cover-4x5_v01.jpg`;
    const r = await api("POST", "/api/project/open-review", { path: PROJECT, file });
    expect(r.status).toBe(200);
    const stat = await fs.stat(P(`${D}/publicacion/cover-4x5/review/ia_charla_${PIECE}_cover-4x5_v01/review.json`));
    expect(stat.isFile()).toBe(true);
  });

  it("approving a cover as final puts it in final/<piece>/ next to the final video", async () => {
    await fs.writeFile(P("proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project" }));
    const file = `${D}/publicacion/cover-9x16/${COVER("v02", "b")}`;
    const r = await api("POST", "/api/project/final", { path: PROJECT, file, acknowledgeOpen: true });
    expect(r.status).toBe(200);
    expect(r.json.final.file).toBe(`final/${PIECE}/ia_charla_${PIECE}_cover-9x16_final.jpg`);
    expect((await fs.stat(P(r.json.final.file))).isFile()).toBe(true);
    expect((await fs.stat(P(file))).isFile()).toBe(true); // the source is untouched
    // a file in the right folder but of the previous round also approves
    const prev = await api("POST", "/api/project/final", { path: PROJECT, file: `${D}/anteriores/publicacion/cover-9x16/${COVER("v01", "a")}`, acknowledgeOpen: true });
    expect(prev.status).toBe(200);
  });

  it("asset request pointers (basedOn / reviewId) resolve in publicacion/ and anteriores/publicacion/", async () => {
    const dp = { layout: DEFAULT_LAYOUT } as unknown as DiscoveredProject;
    const stemV02 = `ia_charla_${PIECE}_cover-9x16_b_v02`;
    const stemV01 = `ia_charla_${PIECE}_cover-9x16_a_v01`;
    const req = (basedOn: string, reviewId?: string) => ({ kind: "variants", count: 1, artifact: "cover-9x16", basedOn, ...(reviewId ? { reviewId } : {}) }) as never;
    expect(await checkAssetPointers(proj, dp, PIECE, req(stemV02), "request")).toBeNull();
    expect(await checkAssetPointers(proj, dp, PIECE, req(stemV01), "request")).toBeNull();
    expect(await checkAssetPointers(proj, dp, PIECE, req(stemV02, `ia_charla_${PIECE}_cover-9x16_v02`), "request")).toBeNull();
    expect(await checkAssetPointers(proj, dp, PIECE, req(stemV01, `ia_charla_${PIECE}_cover-9x16_v01`), "request")).toBeNull();
    expect(await checkAssetPointers(proj, dp, PIECE, req(`ia_charla_${PIECE}_cover-9x16_z_v09`), "request")).toContain("does not exist");
    expect(await checkAssetPointers(proj, dp, PIECE, req(stemV02, "nope"), "request")).toContain("not a review of this piece");
  });

  it("the version chain crosses folders: v02 in publicacion/ finds v01 in anteriores/publicacion/", async () => {
    const ctx = await chainContext(P(`${D}/publicacion/cover-9x16/${COVER("v02", "a")}`));
    expect(ctx?.root).toBe(await fs.realpath(proj));
    expect(ctx?.dirs).toContain(`${D}/anteriores/publicacion/cover-9x16`);
  });
});

describe("the old layout keeps working", () => {
  it("package and project view read assets next to the video", async () => {
    const r = await api("GET", `/api/project/package?path=${encodeURIComponent(PROJECT)}&piece=${PIECE}`);
    const cover = r.json.pieces[0].elements.find((e: { key: string }) => e.key === "cover-9x16");
    expect(cover.variants).toEqual(["a", "b", "c"]);
    expect(cover.review.state).not.toBeNull();
    const d = await api("GET", `/api/project?path=${encodeURIComponent(PROJECT)}`);
    expect(d.json.unclassified).toEqual([]);
  });
});
