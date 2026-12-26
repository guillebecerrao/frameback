/** EP-009 (BL-147): copying a project to another disk, every way it can be cut, and freeing the space afterwards. */
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArchiveOptions } from "./archive.js";
import { CopyNames, portable } from "./archive-plan.js";
import { Journal, readState, startedOf } from "./archive-store.js";
import type { DiskRoot, Disks } from "./disks.js";
import { PROJECT, makeLab, tree, type Api, type Lab } from "./space.fixture.js";

const V = (n: number, dir = "entregas/reel") => `${dir}/demo_calle_reel_v0${n}.mp4`;
const OLD = "entregas/reel/anteriores";
const FINAL = "final/reel/demo_calle_reel_final.mp4";
const RAW = "raw/día 1/Cámara A 10:30.mov";
const AT = "2026-11-25T10:00:00.000Z";
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

class FakeDisks implements Disks {
  reason: string | null = null;
  constructor(public roots: DiskRoot[]) {}
  unavailable() { return this.reason; }
  async list() { return this.roots; }
}

let lab: Lab;
let api: Api;
let disks: FakeDisks;
let disk: string;
let opts: ArchiveOptions;
let outside: string;

beforeEach(async () => {
  lab = await makeLab();
  disk = path.join(lab.tmp, "disk");
  outside = path.join(lab.tmp, "library");
  await fs.mkdir(path.join(disk, "Archivo"), { recursive: true });
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, "music.wav"), "music");
  disks = new FakeDisks([{ id: "disk-1", name: "Respaldo", kind: "external", readOnly: false, path: disk }]);
  await lab.put(RAW, "original one");
  await lab.put("raw/día 1/b.mov", "original two");
  await lab.put("edit/cut.json", "{}");
  await lab.put("edit/cache/frame.bin", "frames");
  await lab.put(V(1, OLD));
  await lab.put(V(2));
  await lab.put(FINAL, `data of ${V(2)}`);
  await lab.put("contexto/brief.md", "brief");
  await fs.symlink(path.join(lab.proj, RAW), path.join(lab.proj, "edit/source.mov"));
  await fs.symlink(path.join(outside, "music.wav"), path.join(lab.proj, "edit/music.wav"));
  await lab.manifest({ reel: { video: { file: FINAL, from: V(2), at: AT } } });
  opts = { lookEveryMs: 0, uncache: async (files) => new Set(files) };
  await serve();
});
afterEach(() => lab.close());

async function serve() {
  api = await lab.serve({ space: { trash: lab.trash, disks, archive: opts } });
}
const state = async () => (await api.get(`/api/project/archive?path=${PROJECT}`)).json;
const start = (extra: object = {}) => api.post("/api/project/archive/start", { path: PROJECT, disk: "disk-1", folder: "Archivo", parts: ["originals", "finals", "record"], confirm: true, ...extra });
const act = (a: "resume" | "cancel") => api.post(`/api/project/archive/${a}`, { path: PROJECT });
const stops = async () => {
  await expect.poll(async () => { const { job } = await state(); return !job || job.phase === "paused"; }, { timeout: 20_000, interval: 20 }).toBe(true);
  return state();
};
const copy = async (extra: object = {}) => {
  const r = await start(extra);
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return stops();
};
const COPY = () => path.join(disk, "Archivo", PROJECT);
const manifestOf = async (dir = COPY()) => JSON.parse(await fs.readFile(path.join(dir, "frameback-archive.json"), "utf8"));
const plan = async () => (await api.get(`/api/project/archive/release?path=${PROJECT}`)).json;
const free = async (parts: string[], extra: object = {}) => api.post("/api/project/archive/release", { path: PROJECT, parts, planHash: (await plan()).planHash, confirm: true, ...extra });
const mine = async () => (await tree(lab.proj)).filter((f) => !f.startsWith(".frameback/"));

describe("the copy", () => {
  it("copies what was chosen, checks it and leaves a manifest; the project is untouched", async () => {
    const before = await mine();
    const s = await copy();
    expect(s).toMatchObject({ job: null, archived: { disk: "Respaldo", folder: `Archivo/${PROJECT}`, parts: ["originals", "finals", "record"], outsideLinks: 0, released: [] } });
    expect(JSON.stringify(s)).not.toContain(lab.tmp);
    const files = (await tree(COPY())).filter((f) => !f.startsWith(".frameback/"));
    expect(files).toEqual(["contexto/brief.md", FINAL, "frameback-archive.json", "proyecto.json", "raw/día 1/b.mov", RAW].sort());
    const m = await manifestOf();
    expect(m.state).toBe("checked");
    expect(m.files).toContainEqual(expect.objectContaining({ path: RAW, size: 12, sha256: sha("original one") }));
    for (const f of m.files) expect(sha(await fs.readFile(path.join(COPY(), f.copiedAs ?? f.path)))).toBe(f.sha256);
    expect(await mine()).toEqual(before);
    expect(await fs.readdir(path.join(disk, "Archivo"))).toEqual([PROJECT]);
    const log = await fs.readFile(path.join(lab.proj, ".frameback/project.log.ndjson"), "utf8");
    expect(log).toContain('"action":"archive"');
  });

  it("symlinks are written down and never followed nor copied", async () => {
    const s = await copy({ parts: ["originals", "workshop"] });
    expect(s.archived.outsideLinks).toBe(1);
    expect(await tree(COPY())).not.toContain("edit/source.mov");
    expect((await manifestOf()).links).toEqual(expect.arrayContaining([
      { path: "edit/source.mov", target: RAW, inside: true, targetCopied: true },
      { path: "edit/music.wav", target: path.join(outside, "music.wav"), inside: false },
    ]));
    expect((await api.get(`/api/project/archive/parts?path=${PROJECT}`)).json.outsideLinks).toEqual(["edit/music.wav"]);
  });

  it("the parts come with their weight", async () => {
    const { parts } = (await api.get(`/api/project/archive/parts?path=${PROJECT}`)).json;
    expect(parts.map((p: { part: string }) => p.part)).toEqual(["originals", "finals", "record", "workshop", "versions"]);
    expect(parts[0]).toMatchObject({ files: 2, bytes: 24, names: ["raw"] });
  });

  it("a simple disk gets portable names, and the manifest says the original one", async () => {
    opts.simpleNames = true;
    await copy();
    expect((await manifestOf()).files).toContainEqual(expect.objectContaining({ path: RAW, copiedAs: "raw/día 1/Cámara A 10_30.mov" }));
    expect(await fs.readFile(path.join(COPY(), "raw/día 1/Cámara A 10_30.mov"), "utf8")).toBe("original one");
  });

  it("names that would be one on the disk are told apart: case, accents' form, replaced characters", () => {
    const n = new CopyNames(true);
    expect([n.of("a/Clip.mov"), n.of("a/clip.mov"), n.of("a/x:1.mov"), n.of("a/x?1.mov")]).toEqual(["a/Clip.mov", "a/clip~2.mov", "a/x_1.mov", "a/x_1~2.mov"]);
    expect([n.of("d\u00eda/1"), n.of("di\u0301a/1")]).toEqual(["d\u00eda/1", "d\u00eda~2/1"]);
    expect(n.of("frameback-archive.json")).toBe("frameback-archive~2.json");
    expect([portable("end. "), portable("a\u0007b")]).toEqual(["end__", "a_b"]);
  });

  it("an existing folder with the project's name is never written into", async () => {
    await fs.mkdir(COPY());
    await fs.writeFile(path.join(COPY(), "proyecto.json"), "someone else's");
    const s = await copy();
    expect(s.archived.folder).toBe(`Archivo/${PROJECT}-2`);
    expect(await tree(COPY())).toEqual(["proyecto.json"]);
    expect(await fs.readFile(path.join(COPY(), "proyecto.json"), "utf8")).toBe("someone else's");
  });
});

describe("where it cannot go", () => {
  const refused = async (extra: object, status: number, code: string) => {
    expect(await start(extra)).toMatchObject({ status, json: { code } });
    expect((await state()).job).toBeNull();
  };
  it("inside the projects, through a symlink, hidden or up, read-only, or a disk that is gone", async () => {
    disks.roots.push({ id: "all", name: "All", kind: "internal", readOnly: false, path: lab.tmp });
    await refused({ disk: "all", folder: "root" }, 409, "bad_destination");
    await refused({ disk: "all", folder: `root/${PROJECT}/edit` }, 409, "bad_destination");
    await fs.symlink(lab.root, path.join(disk, "link"));
    await refused({ folder: "link" }, 400, "invalid_path");
    await refused({ folder: ".hidden" }, 400, "invalid_path");
    await refused({ folder: "../root" }, 400, "invalid_path");
    await refused({ disk: "disk-9" }, 404, "disk_gone");
    disks.roots[0].readOnly = true;
    await refused({}, 409, "bad_destination");
  });
  it("without room nothing starts", async () => {
    opts.freeBytes = async () => ({ free: 1000, block: 512 });
    await refused({}, 507, "no_space");
    expect(await fs.readdir(path.join(disk, "Archivo"))).toEqual([]);
  });
  it("where the system has no way, it says so", async () => {
    disks.reason = "only on a Mac";
    await refused({}, 501, "unavailable");
    expect((await state()).unavailable).toBe("only on a Mac");
  });
  it("browses folders, marks those inside the projects and creates one; no absolute path leaves", async () => {
    disks.roots.push({ id: "all", name: "All", kind: "internal", readOnly: false, path: lab.tmp });
    const at = (d: string, f: string) => api.get(`/api/archive/folders?path=${PROJECT}&disk=${d}&folder=${encodeURIComponent(f)}`);
    expect((await at("disk-1", "")).json).toMatchObject({ folder: "", folders: ["Archivo"], problem: null });
    expect((await at("all", "root")).json.problem).toMatch(/inside your projects/);
    expect((await api.post("/api/archive/folders", { path: PROJECT, disk: "disk-1", folder: "Archivo", name: "2026" })).json).toEqual({ folder: "Archivo/2026" });
    expect((await api.post("/api/archive/folders", { path: PROJECT, disk: "disk-1", folder: "Archivo", name: "2026" })).status).toBe(409);
    expect((await api.post("/api/archive/folders", { path: PROJECT, disk: "all", folder: "root", name: "x" })).status).toBe(409);
    const all = JSON.stringify([(await api.get(`/api/archive/disks?path=${PROJECT}`)).json, (await at("all", "root")).json]);
    expect(all).not.toContain(lab.tmp);
  });
});

describe("cuts", () => {
  const once = (what: (phase: string, rel: string) => Promise<void> | void, when: "copying" | "checking", rel: string) => {
    let done = false;
    opts.onBlock = async (p, r) => {
      if (done || p !== when || r !== rel) return;
      done = true;
      await what(p, r);
    };
  };
  const enospc = () => { throw Object.assign(new Error("full"), { code: "ENOSPC" }); };

  it("the disk fills up: it stops, keeps what it had and goes on", async () => {
    once(enospc, "copying", RAW);
    expect((await copy()).job).toMatchObject({ phase: "paused", pause: { code: "no_space" } });
    expect(await fs.readdir(path.join(disk, "Archivo"))).not.toContain(PROJECT);
    const kept = (await Journal.open(lab.proj, (await state()).job.id)).entries;
    expect(kept.size).toBeGreaterThan(0);
    const again: string[] = [];
    opts.onBlock = (p, r) => void (p === "copying" && again.push(r));
    expect((await act("resume")).status).toBe(200);
    expect((await stops()).archived).toBeTruthy();
    expect(again).toContain(RAW);
    expect(again.filter((r) => kept.has(r))).toEqual([]); // copied before the cut
  });

  it("the disk is pulled out: nothing is created in its place, and it goes on when it is back", async () => {
    once(async () => {
      await fs.rename(disk, `${disk}-away`);
      disks.roots = [];
    }, "copying", RAW);
    expect((await copy()).job.pause.code).toBe("disk_gone");
    expect(await fs.lstat(disk).catch(() => null)).toBeNull();
    await act("resume");
    expect((await stops()).job.pause.code).toBe("disk_gone");
    expect(await fs.lstat(disk).catch(() => null)).toBeNull();
    await fs.rename(`${disk}-away`, disk);
    disks.roots = [{ id: "disk-1", name: "Respaldo", kind: "external", readOnly: false, path: disk }];
    await act("resume");
    expect((await stops()).archived.files).toBeGreaterThan(4);
  });

  it("another disk in its place, or the half copy deleted: it does not go on", async () => {
    once(enospc, "copying", RAW);
    const { job } = await copy();
    await fs.rm(path.join(disk, job.folder), { recursive: true });
    await act("resume");
    expect((await stops()).job.pause.code).toBe("copy_missing");
    expect(await fs.readdir(path.join(disk, "Archivo"))).toEqual([]);
  });

  it("files missing from the half copy when resuming are copied again, also those already checked", async () => {
    once(enospc, "checking", FINAL);
    const { job } = await copy();
    for (const e of (await Journal.open(lab.proj, job.id)).entries.values()) await fs.rm(path.join(disk, job.folder, e.dst));
    await act("resume");
    expect((await stops()).archived).toBeTruthy();
    for (const f of (await manifestOf()).files) expect(sha(await fs.readFile(path.join(COPY(), f.path))), f.path).toBe(f.sha256);
  });

  it("the server restarts in the middle: stopped, and Resume finishes it", async () => {
    once(enospc, "copying", RAW);
    await copy();
    const f = path.join(lab.proj, ".frameback/archive/state.json");
    const s = JSON.parse(await fs.readFile(f, "utf8"));
    s.job = { ...s.job, phase: "copying", pause: null, runner: { pid: 999_999, started: null, at: Date.now(), token: "gone" } };
    await fs.writeFile(f, JSON.stringify(s));
    await serve();
    expect((await state()).job).toMatchObject({ phase: "paused", pause: { code: "restart" } });
    await act("resume");
    expect((await stops()).archived).toBeTruthy();
  });

  it("a file that changes while it is copied, or before its copy is checked, is copied again", async () => {
    once(async () => void (await lab.put(RAW, "original one, longer")), "copying", RAW);
    await copy();
    expect(await fs.readFile(path.join(COPY(), RAW), "utf8")).toBe("original one, longer");
    once(async () => void (await lab.put("contexto/brief.md", "new brief")), "checking", "contexto/brief.md");
    const s = await copy();
    expect(await fs.readFile(path.join(disk, s.archived.folder, "contexto/brief.md"), "utf8")).toBe("new brief");
  });

  it("a file that never stops changing: it stops and says which", async () => {
    let n = 0;
    opts.onBlock = async (p, r) => { if (p === "copying" && r === RAW) await lab.put(RAW, `take ${n++}`); };
    const { job } = await copy();
    expect(job.pause).toMatchObject({ code: "changing" });
    expect(job.pause.message).toContain(RAW);
  });

  it("a copy damaged on the disk is made again; twice, it stops", async () => {
    const big = Buffer.alloc(5 * 1024 * 1024, 7); // read back in two blocks: the second one is damaged after the first
    await lab.put(RAW, big);
    let times = 1;
    opts.onBlock = async (p, r) => {
      if (p !== "checking" || r !== RAW || times-- <= 0) return;
      const { job } = await readState(lab.proj);
      const file = path.join(disk, "Archivo", job!.tmpName, RAW);
      const { mtime } = await fs.stat(file);
      const fh = await fs.open(file, "r+");
      await fh.write("damage", big.length - 10);
      await fh.close();
      await fs.utimes(file, mtime, mtime); // a disk that fails does not say it
    };
    const s = await copy();
    expect(s.job).toBeNull();
    expect(sha(await fs.readFile(path.join(COPY(), RAW)))).toBe(sha(big));
    times = 99;
    const { job } = await copy();
    expect(job.pause).toMatchObject({ code: "bad_copy" });
    expect(job.pause.message).toContain(RAW);
    expect(await fs.readdir(path.join(disk, "Archivo"))).not.toContain(`${PROJECT}-2`);
  });

  it("an agent starts working: it stops; and it does not start while one works", async () => {
    const { rid } = (await api.post("/api/project/open-review", { path: PROJECT, file: V(2) })).json;
    const dir = api.registry.get(rid)!.reviewDir;
    const send = async (s: string) => {
      const f = path.join(dir, "review.json");
      await fs.writeFile(f, JSON.stringify({ ...JSON.parse(await fs.readFile(f, "utf8")), state: s }));
    };
    once(() => send("submitted"), "copying", RAW);
    expect((await copy()).job.pause.code).toBe("busy");
    expect(await act("resume")).toMatchObject({ status: 409, json: { code: "busy" } });
    expect((await act("cancel")).status).toBe(200);
    expect(await start()).toMatchObject({ status: 409, json: { code: "busy" } });
    await send("reviewing");
    expect((await start()).status).toBe(200);
    expect((await stops()).archived).toBeTruthy();
  });

  it("cancel removes only what it wrote", async () => {
    once(enospc, "copying", RAW);
    const { job } = await copy();
    await fs.writeFile(path.join(disk, job.folder, "notes of the owner.txt"), "mine");
    expect((await act("cancel")).json).toMatchObject({ left: job.folder, state: { job: null } });
    expect(await tree(path.join(disk, "Archivo"))).toEqual([`${job.folder.split("/")[1]}/notes of the owner.txt`]);
    once(enospc, "copying", RAW);
    await copy();
    expect((await act("cancel")).json.left).toBeNull();
  });

  it("cancel while it copies", async () => {
    let go!: () => void;
    const held = new Promise<void>((r) => (go = r));
    let inside!: () => void;
    const reached = new Promise<void>((r) => (inside = r));
    once(async () => { inside(); await held; }, "copying", RAW);
    await start();
    await reached;
    expect(await start()).toMatchObject({ status: 409 });
    const c = act("cancel");
    await expect.poll(async () => (await state()).job?.phase).toBe("cancelling");
    expect((await plan()).problem).toBeTruthy();
    go();
    expect((await c).json).toMatchObject({ left: null, state: { job: null, archived: null } });
    expect(await tree(disk)).toEqual([]);
  });
});

describe("freeing the space afterwards", () => {
  it("not without a checked copy", async () => {
    expect((await plan()).problem).toMatch(/archive the project first/);
    expect(await api.post("/api/project/archive/release", { path: PROJECT, parts: ["originals"], planHash: "0".repeat(64), confirm: true })).toMatchObject({ status: 409, json: { code: "not_archived" } });
  });

  it("tells what was copied from what has no other copy, and moves only what was chosen", async () => {
    await copy();
    const p = await plan();
    expect(p.parts.map(({ part, copied, problem }: Record<string, unknown>) => [part, copied, problem])).toEqual([["originals", true, null], ["versions", false, null], ["workshop", false, null]]);
    expect(p.linksToOriginals).toBe(1);
    expect((await free(["originals"])).status).toBe(200);
    expect((await lab.trash.files()).sort()).toEqual(["raw/día 1/b.mov", RAW].sort());
    for (const f of [FINAL, V(1, OLD), V(2), "edit/cut.json", "contexto/brief.md"]) expect(await lab.has(f), f).toBe(true);
    expect((await state()).archived.released).toMatchObject([{ parts: ["originals"], bytes: 24 }]);
    expect(await fs.readFile(path.join(COPY(), RAW), "utf8")).toBe("original one");
  });

  it("what has no other copy needs its own yes; links go as links and what they lead to stays", async () => {
    await copy();
    expect(await free(["workshop", "versions"])).toMatchObject({ status: 400, json: { code: "no_other_copy" } });
    expect(await lab.trash.files()).toEqual([]);
    expect((await free(["workshop", "versions"], { noOtherCopy: true })).status).toBe(200);
    expect(await mine()).toEqual(["contexto/brief.md", V(2), FINAL, "proyecto.json", "raw/día 1/b.mov", RAW].sort());
    expect(await fs.readFile(path.join(outside, "music.wav"), "utf8")).toBe("music");
    expect((await api.post("/api/project/open-review", { path: PROJECT, file: V(2) })).status).toBe(200);
    expect((await api.get(`/api/project?path=${PROJECT}`)).status).toBe(200);
  });

  it("the reviews inside edit/ stay, open, and say why their file is not there", async () => {
    await lab.put("edit/rough_v1.mp4");
    const { entry } = await api.registry.register(path.join(lab.proj, "edit/rough_v1.mp4")); // as `frameback open` does
    expect(entry.reviewDir).toBe(path.join(lab.proj, "edit/review/rough_v1"));
    await copy();
    expect((await free(["workshop"], { noOtherCopy: true })).status).toBe(200);
    expect(await lab.has("edit/review/rough_v1/review.json")).toBe(true);
    expect(await lab.has("edit/rough_v1.mp4")).toBe(false);
    expect((await api.get(`/api/reviews/${entry.rid}`)).json.freed).toMatchObject({ by: "archive" });
  });

  it("not when the original changed, is new, or was not copied", async () => {
    await copy();
    await lab.put(RAW, "ORIGINAL ONE");
    expect((await plan()).parts[0].problem).toMatch(/new or changed/);
    expect(await free(["originals"])).toMatchObject({ status: 409, json: { code: "held_back" } });
    await copy();
    expect((await plan()).parts[0].problem).toBeNull();
    await lab.put("raw/new.mov");
    expect(await free(["originals"])).toMatchObject({ status: 409, json: { code: "held_back" } });
    await copy({ parts: ["finals"] });
    expect(await free(["originals"], { noOtherCopy: true })).toMatchObject({ status: 409, json: { code: "held_back" } });
    expect(await lab.trash.files()).toEqual([]);
  });

  it("not when the copy is damaged, deleted or its disk is gone", async () => {
    await copy();
    await fs.writeFile(path.join(COPY(), RAW), "ORIGINAL ONE"); // same size: only reading it tells
    expect(await free(["originals"])).toMatchObject({ status: 409, json: { code: "bad_copy" } });
    await fs.rm(path.join(COPY(), RAW));
    expect(await free(["originals"])).toMatchObject({ status: 409, json: { code: "bad_copy" } });
    const roots = disks.roots;
    disks.roots = [];
    expect((await plan()).problem).toMatch(/not connected/);
    disks.roots = roots;
    await fs.rm(COPY(), { recursive: true });
    expect((await plan()).problem).toMatch(/not in/);
    expect(await lab.trash.files()).toEqual([]);
    expect(await lab.has(RAW)).toBe(true);
  });

  it("the edit folder is held back without approved finals or when something that stays links into it", async () => {
    await fs.symlink(path.join(lab.proj, "edit/cache"), path.join(lab.proj, "entregas/reel/frames"));
    await copy();
    const held = async () => (await plan()).parts.find((p: { part: string }) => p.part === "workshop").problem;
    expect(await held()).toMatch(/Files that stay use/);
    await fs.rm(path.join(lab.proj, "entregas/reel/frames"));
    await fs.symlink("../..", path.join(lab.proj, "entregas/reel/frames")); // the project itself
    expect(await held()).toMatch(/Files that stay use/);
    await fs.rm(path.join(lab.proj, "entregas/reel/frames"));
    expect(await held()).toBeNull();
    await lab.manifest({});
    expect(await held()).toMatch(/no approved final/);
  });

  it("a final that is not what the project says holds back what has no copy", async () => {
    await copy();
    await fs.writeFile(path.join(lab.proj, FINAL), `DATA of ${V(2)}`);
    expect(await free(["versions"], { noOtherCopy: true })).toMatchObject({ status: 409, json: { code: "final_differs" } });
    expect(await lab.trash.files()).toEqual([]);
  });

  it("when the Trash fails everything goes back", async () => {
    await copy();
    const before = await mine();
    lab.trash.fail = Object.assign(new Error("no"), { code: "EPERM" });
    const r = await free(["originals", "workshop"], { noOtherCopy: true });
    expect(r).toMatchObject({ status: 500, json: { code: "no_permission" } });
    expect(r.json.error).toContain("every file is back");
    expect(await mine()).toEqual(before);
    expect((await state()).archived.released).toEqual([]);
  });

  it("cut after the Trash took them: it is written down when the project is opened", async () => {
    await copy();
    await fs.mkdir(path.join(lab.proj, ".frameback/freed.json"), { recursive: true }); // the record cannot be written
    expect((await free(["versions"], { noOtherCopy: true })).json).toMatchObject({ recorded: false, parts: ["versions"] });
    expect((await state()).archived.released).toEqual([]);
    await fs.rmdir(path.join(lab.proj, ".frameback/freed.json"));
    await api.get(`/api/project?path=${PROJECT}`);
    expect((await state()).archived.released).toMatchObject([{ parts: ["versions"] }]);
  });

  it("a tag or a permission changed since the copy does not hold the originals back: their bytes are read", async () => {
    await copy();
    await fs.chmod(path.join(lab.proj, RAW), 0o600);
    expect((await free(["originals"])).status).toBe(200);
  });

  it("the project lock stays fresh however long it looks", async () => {
    await copy();
    const lock = path.join(lab.proj, ".frameback/.lock");
    const { planHash } = await plan();
    const ages: number[] = [];
    const roots = disks.roots;
    disks.list = async () => {
      if (!ages.length && (await fs.stat(lock).catch(() => null))) {
        await new Promise((r) => setTimeout(r, 2600));
        ages.push(Date.now() - (await fs.stat(lock)).mtimeMs);
      }
      return roots;
    };
    expect((await free(["originals"], { planHash })).status).toBe(200);
    expect(ages[0]).toBeLessThan(2000);
  });

  it("not with a stale plan, nor while an agent works", async () => {
    await copy();
    expect(await free(["originals"], { planHash: "0".repeat(64) })).toMatchObject({ status: 409, json: { code: "plan_stale" } });
    const { rid } = (await api.post("/api/project/open-review", { path: PROJECT, file: V(2) })).json;
    const f = path.join(api.registry.get(rid)!.reviewDir, "review.json");
    await fs.writeFile(f, JSON.stringify({ ...JSON.parse(await fs.readFile(f, "utf8")), state: "processing" }));
    expect(await free(["originals"])).toMatchObject({ status: 409, json: { code: "busy" } });
    expect(await lab.trash.files()).toEqual([]);
  });

  it("only from the page: without Origin, 403", async () => {
    for (const u of ["archive/start", "archive/resume", "archive/cancel", "archive/release"]) expect((await api.post(`/api/project/${u}`, { path: PROJECT }, {})).status, u).toBe(403);
    expect((await api.post("/api/archive/folders", { path: PROJECT }, {})).status).toBe(403);
  });
});

describe("review of 127c4c0: only what is named and just checked can go", () => {
  const J = (id: string) => path.join(lab.proj, ".frameback/archive", `${id}.ndjson`);
  const S = () => path.join(lab.proj, ".frameback/archive/state.json");
  const editState = async (change: (s: any) => void) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    const s = JSON.parse(await fs.readFile(S(), "utf8"));
    change(s);
    await fs.writeFile(S(), JSON.stringify(s));
  };
  const stopAt = (rel: string) => {
    let done = false;
    opts.onBlock = (p, r) => {
      if (done || p !== "copying" || r !== rel) return;
      done = true;
      throw Object.assign(new Error("full"), { code: "ENOSPC" });
    };
  };
  /** whatever is in the Trash is named in the manifest of the copy, and its copy is equal */
  const onlyNamed = async () => {
    const m = await manifestOf();
    const item = (await fs.readdir(lab.trash.dir))[0];
    for (const f of await lab.trash.files()) {
      const named = m.files.find((x: { path: string }) => x.path === f);
      const st = await fs.lstat(path.join(lab.trash.dir, item, f));
      if (st.isSymbolicLink()) expect(m.links.map((l: { path: string }) => l.path), f).toContain(f);
      else {
        expect(named, f).toBeTruthy();
        expect(sha(await fs.readFile(path.join(COPY(), named.copiedAs ?? f))), f).toBe(sha(await fs.readFile(path.join(lab.trash.dir, item, f))));
      }
    }
  };
  const staying = async (part = "originals") => (await plan()).parts.find((p: { part: string }) => p.part === part).stays.list.map((x: { file: string }) => x.file);

  it("1 · folders with odd names are copied; what is left out, or appeared later, is named and stays", async () => {
    for (const d of [".lock", ".cursors", "._x"]) await lab.put(`raw/${d}/take.mov`);
    await lab.put("raw/day/._res", "resource fork");
    await lab.put("raw/day/a.mov");
    await fs.symlink("a.mov", path.join(lab.proj, "raw/day/same.mov"));
    await copy();
    await fs.symlink(path.join(outside, "music.wav"), path.join(lab.proj, "raw/late.wav"));
    expect((await free(["originals"])).status).toBe(200);
    await onlyNamed();
    expect((await manifestOf()).leftOut).toContain("raw/day/._res");
    expect((await staying()).sort()).toEqual(["raw/day/._res", "raw/late.wav"]);
    for (const f of ["raw/day/._res", "raw/late.wav"]) expect(await lab.has(f), f).toBe(true);
    for (const f of ["raw/.lock", "raw/.cursors", "raw/._x", "raw/day/same.mov", "raw/día 1"]) expect(await lab.has(f), f).toBe(false);
    expect(await lab.has("raw")).toBe(true);
  });

  it("2 · a review inside raw/ stays, and an open round there stops everything", async () => {
    const { entry } = await api.registry.register(path.join(lab.proj, "raw/día 1/b.mov"));
    const file = path.join(entry.reviewDir, "review.json");
    const inside = path.relative(lab.proj, file);
    const original = await fs.readFile(file, "utf8");
    await copy();
    await fs.writeFile(file, JSON.stringify({ ...JSON.parse(original), state: "processing" }));
    expect(await free(["originals"])).toMatchObject({ status: 409, json: { code: "busy" } });
    expect(await start()).toMatchObject({ status: 409 });
    await fs.writeFile(file, original);
    expect((await free(["originals"])).status).toBe(200);
    expect(await lab.has(inside)).toBe(true);
    expect(await lab.has("raw/día 1/b.mov")).toBe(false);
  });

  it("2 · finals stay wherever the layout puts them", async () => {
    await lab.put("raw/final/reel/demo_calle_reel_final.mp4", `data of ${V(2)}`);
    await fs.writeFile(path.join(lab.proj, "proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: "Demo", layout: { final: "raw/final" }, finals: { reel: { video: { file: "raw/final/reel/demo_calle_reel_final.mp4", from: V(2), at: AT } } } }));
    await copy();
    await free(["originals"]);
    expect(await lab.has("raw/final/reel/demo_calle_reel_final.mp4")).toBe(true);
    expect(await lab.has(RAW)).toBe(false);
  });

  it("3 · a copy that disappears or changes after being read, before its original moves", async () => {
    await copy();
    const dst = path.join(COPY(), RAW);
    const bytes = await fs.readFile(dst);
    for (const harm of [() => fs.rm(dst), async () => { await fs.rm(dst); await fs.writeFile(dst, "ORIGINAL ONE"); }]) {
      opts.onReread = async (rel) => { if (rel === RAW) await harm(); };
      expect(await free(["originals"])).toMatchObject({ status: 409, json: { code: "bad_copy" } });
      expect(await lab.trash.files()).toEqual([]);
      expect(await lab.has(RAW)).toBe(true);
      opts.onReread = undefined;
      await fs.writeFile(dst, bytes);
    }
  });

  it("3 · when it cannot be sure of reading the disk, it does not say so and frees nothing", async () => {
    opts.uncache = async () => new Set();
    const s = await copy();
    expect(s.archived.fromDisk).toBe(false);
    expect((await manifestOf()).note).not.toMatch(/read back from this disk/);
    const r = await free(["originals"]);
    expect(r).toMatchObject({ status: 409, json: { code: "cannot_verify" } });
    expect(r.json.error).toMatch(/[Ee]ject/);
    expect(await lab.trash.files()).toEqual([]);
  });

  it("4 · another copy after freeing never forgets the one that holds the originals", async () => {
    const first = (await copy()).archived;
    await free(["originals"]);
    const s = await copy({ parts: ["finals", "record"] });
    expect(s.archived.id).not.toBe(first.id);
    expect(s.earlier).toMatchObject([{ id: first.id, disk: "Respaldo", folder: first.folder, released: [{ parts: ["originals"] }] }]);
    expect(await fs.readFile(J(first.id), "utf8")).toContain(sha("original one"));
  });

  it("5 · a tampered journal never makes Cancel delete what is not its own", async () => {
    await fs.writeFile(path.join(outside, "victim.txt"), "precious");
    await fs.writeFile(path.join(disk, "victim.txt"), "precious");
    const line = (dst: string) => JSON.stringify({ src: "raw/x", dst, size: 8, mtimeMs: 0, dstMtimeMs: 0, ctimeMs: 0, ino: 1, sha256: sha("precious") }) + "\n";
    const cases: ((job: { id: string; folder: string }) => Promise<void>)[] = [
      (j) => fs.appendFile(J(j.id), line("../../victim.txt")),
      async (j) => {
        await fs.symlink(outside, path.join(disk, j.folder, "way"));
        await fs.appendFile(J(j.id), line("way/victim.txt"));
      },
      async (j) => {
        await fs.writeFile(path.join(disk, j.folder, "victim.txt"), "precious"); // of the owner, inside the copy
        await fs.appendFile(J(j.id), line("victim.txt"));
      },
    ];
    for (const [i, tamper] of cases.entries()) {
      stopAt(RAW);
      const { job } = await copy();
      await tamper(job);
      const r = await act("cancel");
      expect(await fs.readFile(path.join(outside, "victim.txt"), "utf8")).toBe("precious");
      expect(await fs.readFile(path.join(disk, "victim.txt"), "utf8")).toBe("precious");
      expect(r, String(i)).toMatchObject({ status: 200, json: { left: job.folder, state: { job: null } } });
      if (i === 2) expect(await fs.readFile(path.join(disk, job.folder, "victim.txt"), "utf8")).toBe("precious");
    }
  });

  it("5 · a tampered state is refused whole", async () => {
    stopAt(RAW);
    await copy();
    const good = await fs.readFile(S(), "utf8");
    const before = await tree(disk);
    for (const change of [(s: any) => (s.job.tmpName = "../../library"), (s: any) => (s.job.id = "../../../x"), (s: any) => (s.job.finalName = ".."), (s: any) => (s.job.tmpName = "Archivo")]) { // eslint-disable-line @typescript-eslint/no-explicit-any
      await editState(change);
      for (const a of ["cancel", "resume"] as const) expect(await act(a)).toMatchObject({ status: 409, json: { code: "unreadable_state" } });
      await fs.writeFile(S(), good);
    }
    expect(await tree(disk)).toEqual(before);
    expect((await act("cancel")).json.left).toBeNull();
  });

  it("6 · an original that a version, through any number of links, leads to stays, and it says who needs it", async () => {
    await fs.symlink("b.mov", path.join(lab.proj, "raw/día 1/hop.mov"));
    await fs.symlink(path.join(lab.proj, "raw/día 1/hop.mov"), path.join(lab.proj, "entregas/reel/linked.mov"));
    await copy();
    await free(["originals"]);
    expect(await fs.readFile(path.join(lab.proj, "entregas/reel/linked.mov"), "utf8")).toBe("original two");
    expect(await lab.has(RAW)).toBe(false);
    const part = (await plan()).parts[0];
    expect(part.stays.list.map((x: { file: string }) => x.file).sort()).toEqual(["raw/día 1/b.mov", "raw/día 1/hop.mov"]);
    expect(part.stays.list[0].why).toContain("entregas/reel/linked.mov");
  });

  it("7 · a cut while the folder of the copy was being created: Resume goes on, Cancel cleans it", async () => {
    const half = async (inside: (dir: string) => Promise<unknown>) => {
      stopAt(RAW);
      const { job } = await copy();
      const dir = path.join(disk, job.folder);
      await fs.rm(dir, { recursive: true });
      await fs.rm(J(job.id));
      await fs.mkdir(dir);
      await inside(dir);
      await editState((s) => (s.job.ready = false));
      return job.folder as string;
    };
    await half(async () => undefined);
    await act("resume");
    expect((await stops()).archived).toBeTruthy();
    await half((d) => fs.writeFile(path.join(d, "frameback-archive.json"), "{"));
    expect((await act("cancel")).json.left).toBeNull();
    const folder = await half((d) => fs.writeFile(path.join(d, "mine.txt"), "mine"));
    await act("resume");
    expect((await stops()).job.pause.code).toBe("in_the_way");
    expect((await act("cancel")).json.left).toBe(folder);
    expect(await fs.readFile(path.join(disk, folder, "mine.txt"), "utf8")).toBe("mine");
  });

  it("8 · files that cannot be read, and files too big for the disk, are said plainly", async () => {
    let first = true;
    opts.onBlock = () => { if (first) { first = false; throw Object.assign(new Error("big"), { code: "EFBIG" }); } };
    const { job } = await copy();
    expect(job.pause).toMatchObject({ code: "too_big" });
    expect(job.pause.message).toMatch(/4 GB/);
    await act("resume");
    await stops();
    await fs.writeFile(path.join(COPY(), "frameback-archive.json"), "{ not json");
    expect((await plan()).problem).toMatch(/cannot be read/);
    await fs.writeFile(S(), "{ not json");
    const s = await api.get(`/api/project/archive?path=${PROJECT}`);
    expect(s).toMatchObject({ status: 200, json: { job: null, archived: null } });
    expect(s.json.problem).toMatch(/cannot be read/);
    expect(await start()).toMatchObject({ status: 409, json: { code: "unreadable_state" } });
    expect(await fs.readFile(S(), "utf8")).toBe("{ not json");
  });

  it("8 · letters that some disks take for the same get different names", () => {
    const n = new CopyNames(false);
    expect([n.of("a/stra\u00dfe.mov"), n.of("a/STRASSE.mov")]).toEqual(["a/stra\u00dfe.mov", "a/STRASSE~2.mov"]);
    expect(n.clash("a/stra\u00dfe.mov")).toBe("a/stra\u00dfe~3.mov");
  });

  it("10 · a copy that another live Frameback makes cannot be resumed, however old its last sign", async () => {
    stopAt(RAW);
    await copy();
    const started = await startedOf(process.ppid);
    expect(started).toBeTruthy();
    const runner = { pid: process.ppid, started, at: Date.now() - 600_000, token: "other" };
    await editState((s) => Object.assign(s.job, { phase: "copying", pause: null, runner }));
    expect((await state()).job.phase).toBe("copying");
    for (const a of ["resume", "cancel"] as const) expect(await act(a)).toMatchObject({ status: 409, json: { code: "busy" } });
    await editState((s) => (s.job.runner.started = "Thu Jan  1 00:00:00 1970")); // the same number, another program
    expect((await state()).job).toMatchObject({ phase: "paused", pause: { code: "restart" } });
    expect((await act("resume")).status).toBe(200);
    expect((await stops()).archived).toBeTruthy();
  });

  it("a folder of the copy that leads back to the project is not a copy", async () => {
    await copy();
    await fs.rename(path.join(COPY(), "raw"), path.join(disk, "raw-away"));
    await fs.symlink(path.join(lab.proj, "raw"), path.join(COPY(), "raw"));
    expect(await free(["originals"])).toMatchObject({ status: 409, json: { code: "bad_copy" } });
    await fs.rm(path.join(COPY(), "raw"));
    await fs.mkdir(path.join(COPY(), "raw/día 1"), { recursive: true });
    for (const f of [RAW, "raw/día 1/b.mov"]) await fs.link(path.join(lab.proj, f), path.join(COPY(), f)); // the very same files
    expect(await free(["originals"])).toMatchObject({ status: 409, json: { code: expect.stringMatching(/bad_copy|held_back/) } });
    expect(await lab.trash.files()).toEqual([]);
    expect(await lab.has(RAW)).toBe(true);
  });

  it("a manifest of the copy that does not name a file holds the originals back", async () => {
    await copy();
    const f = path.join(COPY(), "frameback-archive.json");
    const m = JSON.parse(await fs.readFile(f, "utf8"));
    m.files = m.files.filter((x: { path: string }) => x.path !== RAW);
    await fs.writeFile(f, JSON.stringify(m));
    expect(await free(["originals"])).toMatchObject({ status: 409, json: { code: "held_back" } });
  });

  it("when taking the copy out of memory fails, it says so plainly", async () => {
    await copy();
    opts.uncache = async () => { throw new Error("no osascript"); };
    const r = await free(["originals"]);
    expect(r).toMatchObject({ status: 409, json: { code: "cannot_verify" } });
    expect(r.json.error).toMatch(/[Ee]ject/);
  });

  it("the history says which copies are there, which are not found and which have their disk away", async () => {
    const places = async () => (await api.get(`/api/project/archive/copies?path=${PROJECT}`)).json.copies;
    const a = (await copy()).archived.id;
    const b = (await copy()).archived.id;
    expect(await places()).toEqual({ [a]: "there", [b]: "there" });
    await fs.rename(COPY(), `${COPY()}-moved`);
    expect(await places()).toEqual({ [a]: "missing", [b]: "there" });
    const { roots } = disks;
    disks.roots = [];
    expect(await places()).toEqual({ [a]: "disconnected", [b]: "disconnected" });
    disks.roots = [{ ...roots[0], problem: "This disk does not answer" }];
    expect(await places()).toEqual({ [a]: "disconnected", [b]: "disconnected" });
  });

  it("a folder that goes away while it is looked at (someone comments) holds nothing: it does not stop the copy", async () => {
    const real = fs.readdir;
    let gone = 0;
    const spy = vi.spyOn(fs, "readdir").mockImplementation((async (dir: string, ...rest: unknown[]) => {
      if (String(dir).endsWith("/review/gone")) {
        gone++;
        await fs.rm(dir, { recursive: true, force: true });
      } else if (String(dir).endsWith("/entregas/reel/review")) await fs.mkdir(path.join(dir, "gone"), { recursive: true }); // there when its parent is read
      return (real as (...a: unknown[]) => unknown).call(fs, dir, ...rest);
    }) as never);
    try {
      await fs.mkdir(path.join(lab.proj, "entregas/reel/review"), { recursive: true });
      const s = await copy();
      expect(s).toMatchObject({ job: null, archived: { parts: ["originals", "finals", "record"] } });
      expect(gone).toBeGreaterThan(1);
    } finally {
      spy.mockRestore();
    }
  });
});
