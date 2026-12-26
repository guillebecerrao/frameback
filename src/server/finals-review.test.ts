/**
 * BL-107 — approving as final leaves the review consistent: pointer, copy, review record and event, all or nothing;
 * a project whose pointer exists but whose review was never marked reads as approved (without writing). Made-up names.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createApp } from "./app.js";
import { Registry } from "./registry.js";
import type { FinalOptions } from "./finals.js";
import * as S from "../core/store.js";

const PROJECT = "2026-11-20_demo_calle";
const V07 = "entregas/reel/demo_calle_reel_v07.mp4";
const V06 = "entregas/reel/demo_calle_reel_v06.mp4";
const FINAL = "final/reel/demo_calle_reel_final.mp4";

let tmp: string;
let root: string;
let proj: string;
const closers: (() => Promise<void> | void)[] = [];
const P = (rel: string) => path.join(proj, ...rel.split("/"));

function call(port: number, method: string, p: string, body?: unknown): Promise<{ status: number; json: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: p, method, headers: { Host: `127.0.0.1:${port}`, "Content-Type": "application/json" } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const t = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode ?? 0, json: (() => { try { return JSON.parse(t); } catch { return null; } })() });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

async function local(finals: FinalOptions = {}): Promise<number> {
  const server = http.createServer(createApp({ registry: new Registry(), root, finals }));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  closers.push(() => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }));
  return (server.address() as AddressInfo).port;
}

const approve = (port: number, file: string) => call(port, "POST", "/api/project/final", { path: PROJECT, file });
const read = (rel: string) => fs.readFile(P(rel), "utf8");
const events = async (dir: string) => (await S.readEvents(dir)).map((e) => e.type);
let v07Dir: string;
let v06Dir: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-bl107-"));
  root = path.join(tmp, "root");
  proj = path.join(root, PROJECT);
  await fs.mkdir(path.join(proj, "entregas/reel"), { recursive: true });
  await fs.writeFile(P("proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: "Demo" }, null, 2));
  await fs.writeFile(P(V07), "video-v07");
  await fs.writeFile(P(V06), "video-v06");
  v07Dir = (await S.openReview(P(V07))).dir;
  v06Dir = (await S.openReview(P(V06))).dir;
});
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("approving as final records the approval on the review", () => {
  it("marks review.json (state untouched) and appends review.final_approved; another version is not marked", async () => {
    const port = await local();
    const r = await approve(port, V07);
    expect(r.status).toBe(200);
    const rv = await S.readReview(v07Dir);
    expect(rv.state).toBe("reviewing");
    expect(rv.approvedFinal).toEqual({ at: r.json.final.at, file: FINAL });
    expect(await events(v07Dir)).toEqual(["review.opened", "review.final_approved"]);
    expect((await S.readReview(v06Dir)).approvedFinal ?? null).toBeNull();
    expect(await events(v06Dir)).toEqual(["review.opened"]);
    // the project detail reports it
    const d = await call(port, "GET", `/api/project?path=${PROJECT}`);
    const info = (f: string) => d.json.reviews.find((x: { file: string }) => x.file === f);
    expect(info(V07)).toMatchObject({ approvedFinal: true, isFinal: true });
    expect(info(V06)).toMatchObject({ approvedFinal: false, isFinal: false });
  });

  it("a video without review still approves (nothing to mark)", async () => {
    await fs.writeFile(P("entregas/reel/demo_calle_reel_v08.mp4"), "video-v08");
    expect((await approve(await local(), "entregas/reel/demo_calle_reel_v08.mp4")).status).toBe(200);
  });

  it("a failure after the review was marked rolls it back: no pointer, no copy, review.json and events as before", async () => {
    const before = await read("proyecto.json");
    const reviewBefore = await fs.readFile(path.join(v07Dir, "review.json"), "utf8");
    const eventsBefore = await fs.readFile(path.join(v07Dir, "events.ndjson"), "utf8");
    const port = await local({ faults: { afterReview: () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); } } });
    expect((await approve(port, V07)).status).toBe(507);
    expect(await fs.readFile(path.join(v07Dir, "review.json"), "utf8")).toBe(reviewBefore);
    expect(await fs.readFile(path.join(v07Dir, "events.ndjson"), "utf8")).toBe(eventsBefore);
    expect(await read("proyecto.json")).toBe(before);
    expect(await fs.readdir(P("final/reel"))).toEqual([]);
    // and approving again afterwards works and is fully recorded
    expect((await approve(await local(), V07)).status).toBe(200);
    expect((await S.readReview(v07Dir)).approvedFinal?.file).toBe(FINAL);
  });
});

describe("half-done project (pointer present, review never marked: the demo case)", () => {
  it("reads as approved without writing anything", async () => {
    const m = JSON.parse(await read("proyecto.json"));
    m.finals = { reel: { video: { file: FINAL, from: V07, at: "2026-12-18T01:49:15.000Z" } } };
    await fs.writeFile(P("proyecto.json"), JSON.stringify(m, null, 2));
    await fs.mkdir(P("final/reel"), { recursive: true });
    await fs.writeFile(P(FINAL), "video-v07");
    const snap = async () => [await read("proyecto.json"), await fs.readFile(path.join(v07Dir, "review.json"), "utf8"), await fs.readFile(path.join(v07Dir, "events.ndjson"), "utf8")];
    const before = await snap();
    const port = await local();
    const d = await call(port, "GET", `/api/project?path=${PROJECT}`);
    const info = (f: string) => d.json.reviews.find((x: { file: string }) => x.file === f);
    expect(info(V07)).toMatchObject({ state: "reviewing", isFinal: true, approvedFinal: false });
    expect(info(V06).isFinal).toBe(false);
    expect(await snap()).toEqual(before);
  });
});

describe("BL-107 rework", () => {
  it("approving the version that already is the final is idempotent: 200, nothing written", async () => {
    const port = await local();
    const first = await approve(port, V07);
    const snap = async () => [await read("proyecto.json"), await fs.readFile(path.join(v07Dir, "review.json"), "utf8"), await fs.readFile(path.join(v07Dir, "events.ndjson"), "utf8"), (await fs.readdir(P("final/reel"))).join(","), await read(".frameback/project.log.ndjson")];
    const before = await snap();
    const again = await approve(port, V07);
    expect(again.status).toBe(200);
    expect(again.json.final).toEqual(first.json.final);
    expect(await snap()).toEqual(before);
  });

  it("readEvents skips an unknown event type (one warning) and keeps the known ones", async () => {
    await fs.appendFile(path.join(v07Dir, "events.ndjson"), JSON.stringify({ seq: 99, at: "2026-12-18T00:00:00.000Z", type: "review.future_thing", review: "x", actor: "system" }) + "\n");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect((await S.readEvents(v07Dir)).map((e) => e.type)).toEqual(["review.opened"]);
    await S.readEvents(v07Dir);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe("BL-107 · only the current pointer says which version is final", () => {
  it("approve v06 → approve v07: v06 keeps its history mark but is not final; approve v06 again flips it", async () => {
    const port = await local();
    const isFinal = async (f: string) => (await call(port, "GET", `/api/project?path=${PROJECT}`)).json.reviews.find((x: { file: string }) => x.file === f);
    expect((await approve(port, V06)).status).toBe(200);
    expect((await approve(port, V07)).status).toBe(200);
    expect(await isFinal(V06)).toMatchObject({ isFinal: false, approvedFinal: true });
    expect(await isFinal(V07)).toMatchObject({ isFinal: true, approvedFinal: true });
    expect((await approve(port, V06)).status).toBe(200);
    expect(await isFinal(V06)).toMatchObject({ isFinal: true });
    expect(await isFinal(V07)).toMatchObject({ isFinal: false });
  });
});
