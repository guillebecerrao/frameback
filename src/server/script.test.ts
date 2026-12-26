import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as S from "../core/store.js";
import type { Comment, ReviewBundle } from "../core/api.js";
import { startServer, prepareReview, type RunningServer } from "./index.js";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "../core/__fixtures__/script");
let tmp: string;
let server: RunningServer;
let n = 0;

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-script-"));
  server = await startServer({ port: 0, serveWeb: false });
});
afterAll(async () => {
  await server.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

/** a fresh video folder per test: `<tmp>/tN/<stem>.mp4` (+ optional sidecar text) */
async function video(sidecar?: string | Buffer, stem = "final_v2"): Promise<string> {
  const dir = path.join(tmp, `t${++n}`);
  await fs.mkdir(dir);
  const v = path.join(dir, `${stem}.mp4`);
  await fs.writeFile(v, Buffer.alloc(2000, 7));
  if (sidecar !== undefined) await fs.writeFile(path.join(dir, `${stem}.script.json`), sidecar);
  return v;
}
const fixture = (name: string) => fs.readFile(path.join(FIX, name), "utf8");
const api = (p: string, json?: unknown) =>
  fetch(`${server.url}${p}`, { method: json === undefined ? "GET" : "POST", headers: json === undefined ? {} : { "Content-Type": "application/json" }, body: json === undefined ? undefined : JSON.stringify(json) });
const register = async (v: string, extra: object = {}) => (await (await api("/api/reviews", { video: v, ...extra })).json()) as { rid: string; warnings?: string[] };
const bundle = async (rid: string) => (await (await api(`/api/reviews/${rid}`)).json()) as ReviewBundle;

describe("script resolution and freezing", () => {
  it("freezes a valid sidecar and serves it in the bundle", async () => {
    const v = await video(await fixture("prewritten.script.json"));
    const prepared = await prepareReview(v);
    expect(prepared.review.script).toMatchObject({ file: "script.json", sourceFile: "../../final_v2.script.json", scriptId: expect.any(String), version: expect.any(Number) });
    // fixture hash is "aaaa…" and the video hash differs -> stale
    expect(prepared.review.script?.status).toBe("stale");
    expect(prepared.warnings.join("\n")).toMatch(/stale/);
    const frozen = JSON.parse(await fs.readFile(path.join(prepared.dir, "script.json"), "utf8"));
    expect(frozen.kind).toBe("frameback.script");
    const { rid } = await register(v);
    const b = await bundle(rid);
    expect(b.script?.sections.length).toBeGreaterThan(0);
    expect(b.scriptStatus).toBe("stale");
  });

  it("status is ok when the sidecar carries the video hash", async () => {
    const v = await video();
    const hash = (await S.fingerprintVideo(v)).hash;
    const doc = JSON.parse(await fixture("prewritten.script.json"));
    doc.video.hash = hash;
    await fs.writeFile(path.join(path.dirname(v), "final_v2.script.json"), JSON.stringify(doc));
    expect((await prepareReview(v)).review.script?.status).toBe("ok");
  });

  it("freezes the resolved document: sections in video order", async () => {
    const doc = JSON.parse(await fixture("prewritten.script.json"));
    doc.sections = [doc.sections[1], doc.sections[0], ...doc.sections.slice(2)];
    const v = await video(JSON.stringify(doc));
    const p = await prepareReview(v);
    const frozen = JSON.parse(await fs.readFile(path.join(p.dir, "script.json"), "utf8"));
    expect(frozen.sections[0].id).toBe("s-hook");
    expect(p.review.script?.warnings?.join()).toMatch(/reordered/);
  });

  it("no sidecar -> no script; bundle has script: null", async () => {
    const v = await video();
    const { rid } = await register(v);
    const b = await bundle(rid);
    expect(b.script).toBeNull();
    expect(b.scriptStatus).toBeNull();
    expect(b.review.script ?? null).toBeNull();
  });

  it("invalid sidecar -> warning, no script, no crash", async () => {
    const v = await video(await fixture("invalid.script.json"));
    const p = await prepareReview(v);
    expect(p.review.script ?? null).toBeNull();
    expect(p.warnings.join("\n")).toMatch(/ignored invalid script final_v2\.script\.json/);
    const junk = await video("{not json");
    expect((await prepareReview(junk)).warnings.join()).toMatch(/ignored invalid script/);
  });

  it("sidecar over 2 MB -> warning, no script", async () => {
    const v = await video(Buffer.alloc(2 * 1024 * 1024 + 10, 0x20));
    const p = await prepareReview(v);
    expect(p.review.script ?? null).toBeNull();
    expect(p.warnings.join()).toMatch(/over the 2 MB limit/);
  });

  it("--no-script skips an existing sidecar", async () => {
    const v = await video(await fixture("prewritten.script.json"));
    const p = await prepareReview(v, { noScript: true });
    expect(p.review.script ?? null).toBeNull();
    await expect(fs.stat(path.join(p.dir, "script.json"))).rejects.toThrow();
  });

  it("--script re-freezes an existing review; without it the frozen copy stays", async () => {
    const v = await video();
    expect((await prepareReview(v)).review.script ?? null).toBeNull();
    const external = path.join(path.dirname(v), "other.json");
    await fs.writeFile(external, await fixture("prewritten.script.json"));
    // a later plain open does not pick up a sidecar that appeared afterwards
    await fs.copyFile(external, path.join(path.dirname(v), "final_v2.script.json"));
    expect((await prepareReview(v)).review.script ?? null).toBeNull();
    const p = await prepareReview(v, { scriptPath: external });
    expect(p.created).toBe(false);
    expect(p.review.script?.sourceFile).toBe("../../other.json");
    expect((await S.readScript(p.dir))?.scriptId).toBeTruthy();
    // an invalid explicit script keeps the previous frozen copy and warns
    const bad = path.join(path.dirname(v), "bad.json");
    await fs.writeFile(bad, "{}");
    const again = await prepareReview(v, { scriptPath: bad });
    expect(again.warnings.join()).toMatch(/ignored invalid script bad\.json/);
    expect(again.review.script?.sourceFile).toBe("../../other.json");
  });

  it("never follows a sidecar symlink out of the video's folder", async () => {
    const v = await video();
    const outside = path.join(tmp, "outside.script.json");
    await fs.writeFile(outside, await fixture("prewritten.script.json"));
    await fs.symlink(outside, path.join(path.dirname(v), "final_v2.script.json"));
    const p = await prepareReview(v);
    expect(p.review.script ?? null).toBeNull();
    expect(p.warnings.join()).toMatch(/points outside the video's folder/);
  });

  it("places sections from beats using the frozen timeline", async () => {
    const doc = JSON.parse(await fixture("prewritten.script.json"));
    for (const s of doc.sections) if (s.beats?.length) delete s.ranges;
    const v = await video(JSON.stringify(doc));
    const tl = path.join(path.dirname(v), "final_v2.timeline.json");
    await fs.copyFile(path.join(FIX, "timeline.json"), tl);
    const p = await prepareReview(v);
    const frozen = await S.readScript(p.dir);
    expect(frozen?.sections.find((s) => s.id === "s-hook")?.ranges?.length).toBeGreaterThan(0);
  });
});

describe("POST comment with a script target", () => {
  const post = (rid: string, anchor: object) => api(`/api/reviews/${rid}/comments`, { comment: { anchor, category: "other", body: "about the script" } });

  it("valid target without time -> 201; the comment keeps the target", async () => {
    const v = await video(await fixture("prewritten.script.json"));
    const { rid } = await register(v);
    const res = await post(rid, { target: { kind: "section", id: "s-hook" } });
    expect(res.status).toBe(201);
    const c = (await res.json()) as Comment;
    expect(c.anchor.target?.id).toBe("s-hook");
    expect(c.anchor.time ?? null).toBeNull();
  });

  it("target that does not exist -> 400 invalid_target", async () => {
    const v = await video(await fixture("prewritten.script.json"));
    const { rid } = await register(v);
    for (const target of [{ kind: "section", id: "s-nope" }, { kind: "animation", id: "s-hook" }, { kind: "text", id: "s-hook", field: "purpose", quote: "x", offsets: { start: 0, end: 9999 } }]) {
      const res = await post(rid, { target });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "invalid_target" });
    }
    expect((await S.listComments(path.join(path.dirname(v), "review", "final_v2"))).length).toBe(0);
  });

  it("a review with neither script nor timeline rejects any target; shape errors stay `invalid`", async () => {
    const v = await video();
    const { rid } = await register(v);
    const res = await post(rid, { target: { kind: "section", id: "s-hook" } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "invalid_target" });
    const shape = await post(rid, { target: { kind: "text", id: "s-hook" } });
    expect(shape.status).toBe(400);
    expect(await shape.json()).toMatchObject({ code: "invalid" });
  });
});

describe("script versions (BL-042)", () => {
  /** v1 and v2 of one video in a folder; v2 is opened after v1, so `previous` links them */
  async function chain() {
    const doc = JSON.parse(await fixture("prewritten.script.json"));
    const dir = path.join(tmp, `t${++n}`);
    await fs.mkdir(dir);
    const v1 = path.join(dir, "final_v1.mp4"), v2 = path.join(dir, "final_v2.mp4");
    await fs.writeFile(v1, Buffer.alloc(2000, 5));
    await fs.writeFile(v2, Buffer.alloc(2000, 6));
    await fs.writeFile(path.join(dir, "final_v1.script.json"), JSON.stringify({ ...doc, version: 1, title: "First cut", original: undefined }));
    await fs.writeFile(path.join(dir, "final_v2.script.json"), JSON.stringify(doc));
    await register(v1);
    return { r1: (await register(v1)).rid, r2: (await register(v2)).rid, dir };
  }
  it("lists v1, v2 and the original; fetches each one read-only", async () => {
    const { r2 } = await chain();
    const list = (await (await api(`/api/reviews/${r2}/script-versions`)).json()) as { versions: { id: string; kind: string; label: string; isCurrent: boolean; version: number | null; scriptId: string }[] };
    expect(list.versions.map((v) => [v.id, v.label, v.isCurrent])).toEqual([["final_v1", "v1", false], ["final_v2", "v2", true], ["original", "Original", false]]);
    expect(list.versions[0]).toMatchObject({ kind: "version", scriptId: "demo-video", version: 1 });
    const v1 = (await (await api(`/api/reviews/${r2}/script-versions/final_v1`)).json()) as { script: { title: string }; status: string | null };
    expect(v1.script.title).toBe("First cut");
    const orig = (await (await api(`/api/reviews/${r2}/script-versions/original`)).json()) as { script: { sections: { ranges: unknown[] }[]; original: unknown }; timeline: unknown };
    expect(orig.timeline).toBeNull();
    expect(orig.script.original).toBeNull();
    expect(orig.script.sections.every((s) => s.ranges.length === 0)).toBe(true);
  });
  it("is empty without previous versions or an original, and refuses ids outside the chain", async () => {
    const doc = JSON.parse(await fixture("prewritten.script.json"));
    delete doc.original;
    const { rid } = await register(await video(JSON.stringify(doc), "solo_v1"));
    expect(await (await api(`/api/reviews/${rid}/script-versions`)).json()).toEqual({ versions: [] });
    expect((await api(`/api/reviews/${rid}/script-versions/original`)).status).toBe(404);
    const { r2 } = await chain();
    for (const bad of ["..%2F..%2Fetc", "solo_v1", "nope", "final_v9"]) {
      expect((await api(`/api/reviews/${r2}/script-versions/${bad}`)).status, bad).toBe(404);
    }
  });
  it("a lone version with an original is still a choice", async () => {
    const { rid } = await register(await video(await fixture("prewritten.script.json")));
    const list = (await (await api(`/api/reviews/${rid}/script-versions`)).json()) as { versions: { id: string }[] };
    expect(list.versions.map((v) => v.id)).toEqual(["final_v2", "original"]);
  });
});

describe("BL-041 · script change proposals over HTTP", () => {
  it("the bundle carries the proposal; accept-proposal records it (409 on a stale revision) and the frozen script stays", async () => {
    const v = await video(await fixture("proposal-v1.script.json"), "final_v1");
    const { rid } = await register(v);
    const dir = path.join(path.dirname(v), "review", "final_v1");
    const created = (await (await api(`/api/reviews/${rid}/comments`, {
      comment: { anchor: { target: { kind: "section", id: "s-hook" } }, category: "other", body: "Sharper hook" },
    })).json()) as Comment;
    const frozen = await fs.readFile(path.join(dir, "script.json"), "utf8");
    await S.updateCommentAgent(dir, created.id, {
      status: "prepared",
      proposal: { target: { kind: "text", id: "s-hook", field: "text" }, before: "costs you a day", after: "<b>burns</b> a full day" },
    });
    const b = await bundle(rid);
    expect(b.comments.find((c) => c.id === created.id)?.agent.proposal).toMatchObject({ revision: 1, after: "<b>burns</b> a full day" });

    const stale = await api(`/api/reviews/${rid}/comments/${created.id}/accept-proposal`, { revision: 2 });
    expect(stale.status).toBe(409);
    const bad = await api(`/api/reviews/${rid}/comments/${created.id}/accept-proposal`, { revision: "1" });
    expect(bad.status).toBe(400);
    const ok = await api(`/api/reviews/${rid}/comments/${created.id}/accept-proposal`, { revision: 1 });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Comment).human.acceptedProposal?.revision).toBe(1);
    expect((await S.readEvents(dir)).at(-1)).toMatchObject({ type: "comment.proposal_accepted", actor: "human", commentId: created.id });
    expect(await fs.readFile(path.join(dir, "script.json"), "utf8")).toBe(frozen);
    expect((await bundle(rid)).script?.sections.find((s) => s.id === "s-hook")?.text).toBe("Every review round costs you a day.");
  });
});
