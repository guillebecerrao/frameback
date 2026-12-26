/**
 * EP-009 (BL-147) on real file systems: two small disk images (exFAT and APFS) mounted on temporary folders, never in
 * /Volumes nor shown by the Finder. Only what is mounted here is unmounted. Mac only.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ArchiveOptions } from "./archive.js";
import type { DiskRoot } from "./disks.js";
import { PROJECT, makeLab, tree, type Api, type Lab } from "./space.fixture.js";
import { discard, stage, systemTrash } from "./trash.js";

const run = promisify(execFile);
const RAW = "raw/día 1/Cámara A 10:30.mov";
const MB = 1024 * 1024;

describe.skipIf(process.platform !== "darwin")("real disks", () => {
  let lab: Lab;
  let api: Api;
  const opts: ArchiveOptions = { lookEveryMs: 0 };
  const mounted = new Set<string>();
  const at = (kind: string) => path.join(lab.tmp, `mnt-${kind}`);
  const image = (kind: string) => path.join(lab.tmp, `${kind}.dmg`);
  const mount = async (kind: string) => {
    await run("/usr/bin/hdiutil", ["attach", image(kind), "-mountpoint", at(kind), "-nobrowse", "-noautoopen"]);
    mounted.add(at(kind));
  };
  const unmount = async (kind: string) => {
    await run("/usr/bin/hdiutil", ["detach", at(kind), "-force"]);
    mounted.delete(at(kind));
  };

  beforeAll(async () => {
    lab = await makeLab();
    for (const [kind, type] of [["exfat", "ExFAT"], ["apfs", "APFS"]]) {
      await run("/usr/bin/hdiutil", ["create", "-size", "90m", "-fs", type, "-volname", `FB${kind}`, image(kind)]);
      await fs.mkdir(at(kind));
      await mount(kind);
    }
    await lab.put(RAW, Buffer.alloc(9 * MB, 3));
    await lab.put("raw/día 1/Clip.mov", "one");
    await lab.put("final/reel/demo_calle_reel_final.mp4", "final");
    await lab.manifest({});
    // an id only exists while its image is mounted, as in the system's list
    const list = async (): Promise<DiskRoot[]> => ["exfat", "apfs"].filter((k) => mounted.has(at(k))).map((k) => ({ id: k, name: k, kind: "external", readOnly: false, path: at(k) }));
    opts.freeBytes = async () => ({ free: 1e12, block: 4096 }); // the images are smaller than the margin
    api = await lab.serve({ space: { trash: lab.trash, disks: { unavailable: () => null, list }, archive: opts } });
  }, 120_000);
  afterAll(async () => {
    for (const m of [...mounted]) await run("/usr/bin/hdiutil", ["detach", m, "-force"]);
    await lab.close(); // only once nothing is mounted inside
  }, 120_000);

  const visible = async (kind: string) => (await fs.readdir(at(kind))).filter((n) => !n.startsWith(".")).sort();
  const state = async () => (await api.get(`/api/project/archive?path=${PROJECT}`)).json;
  const stops = async () => {
    await expect.poll(async () => { const { job } = await state(); return !job || job.phase === "paused"; }, { timeout: 60_000, interval: 50 }).toBe(true);
    return state();
  };
  const copy = async (disk: string) => {
    const r = await api.post("/api/project/archive/start", { path: PROJECT, disk, folder: "", parts: ["originals", "finals", "record"], confirm: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    return stops();
  };

  it("exFAT: portable names, checked, and nothing but the copy", async () => {
    expect((await copy("exfat")).job).toBeNull();
    const m = JSON.parse(await fs.readFile(path.join(at("exfat"), PROJECT, "frameback-archive.json"), "utf8"));
    expect(m.files.find((f: { path: string }) => f.path === RAW)).toMatchObject({ copiedAs: "raw/día 1/Cámara A 10_30.mov" });
    expect(await visible("exfat")).toEqual([PROJECT]);
  });

  it("APFS: the names stay", async () => {
    expect((await copy("apfs")).job).toBeNull();
    expect((await fs.stat(path.join(at("apfs"), PROJECT, RAW))).size).toBe(9 * MB);
  });

  it("a copy that went bad on the disk after being written is noticed, though this computer still remembers the good one", async () => {
    const bytes = randomBytes(5 * MB);
    const take = await lab.put("raw/take.mov", bytes);
    for (const kind of ["exfat", "apfs"]) {
      const s = await copy(kind);
      expect(s).toMatchObject({ job: null, archived: { fromDisk: true } });
      const own = path.join(at(kind), s.archived.folder, "raw/take.mov");
      const where = (await fs.readFile(image(kind))).indexOf(bytes.subarray(3 * MB, 3 * MB + 64));
      expect(where).toBeGreaterThan(0);
      const img = await fs.open(image(kind), "r+"); // under the mounted disk
      await img.write("damage", where);
      await img.sync();
      await img.close();
      expect((await fs.readFile(own)).equals(bytes)).toBe(true); // an ordinary reading says all is well
      const { planHash } = (await api.get(`/api/project/archive/release?path=${PROJECT}`)).json;
      expect(await api.post("/api/project/archive/release", { path: PROJECT, parts: ["originals"], planHash, confirm: true })).toMatchObject({ status: 409, json: { code: "bad_copy" } });
      expect(await lab.trash.files()).toEqual([]);
      await fs.rename(path.join(at(kind), s.archived.folder), path.join(at(kind), ".done")); // `rm` cannot remove accented folders from exFAT on a Mac
    }
    await fs.rm(take);
  });

  it("the disk is pulled out in the middle: nothing is written on the Mac, and it goes on when it is back", async () => {
    let pulled = false;
    opts.onBlock = async (p, r) => {
      if (pulled || p !== "copying" || r !== RAW) return;
      pulled = true;
      await unmount("exfat");
    };
    expect((await copy("exfat")).job.pause.code).toBe("disk_gone");
    expect(await fs.readdir(at("exfat"))).toEqual([]); // the mount point, on the Mac's disk
    await api.post("/api/project/archive/resume", { path: PROJECT });
    expect((await stops()).job.pause.code).toBe("disk_gone");
    expect(await fs.readdir(at("exfat"))).toEqual([]);
    await mount("exfat");
    await api.post("/api/project/archive/resume", { path: PROJECT });
    expect(await stops()).toMatchObject({ job: null, archived: { folder: `${PROJECT}-2` } });
  });

  it("exFAT: a cut while the folder of the copy was being made leaves nothing behind when cancelled", async () => {
    const file = path.join(lab.proj, ".frameback/archive/state.json");
    let stop = true;
    opts.onBlock = () => { if (stop) { stop = false; throw Object.assign(new Error("full"), { code: "ENOSPC" }); } };
    const { job } = await copy("exfat");
    const dir = path.join(at("exfat"), job.folder);
    for (const n of await fs.readdir(dir)) if (n !== "frameback-archive.json" && !n.startsWith("._")) await run("/bin/rm", ["-rf", path.join(dir, n)]);
    expect((await fs.readdir(dir)).filter((n) => !n.startsWith("._"))).toEqual(["frameback-archive.json"]);
    const s = JSON.parse(await fs.readFile(file, "utf8"));
    s.job.ready = false;
    await fs.writeFile(file, JSON.stringify(s));
    expect((await api.post("/api/project/archive/cancel", { path: PROJECT })).json.left).toBeNull();
    expect((await fs.readdir(at("exfat"))).filter((n) => n.includes(".copying-"))).toEqual([]);
  });

  it("exFAT: cancelling takes away accented folders too, in either form", async () => {
    const extra = await lab.put("raw/di\u0301a 2/x.mov", "x");
    const copied: string[] = [];
    opts.onBlock = (p, r) => { copied.push(r); if (p === "checking") throw Object.assign(new Error("full"), { code: "ENOSPC" }); };
    const before = await visible("exfat");
    expect((await copy("exfat")).job).toBeTruthy();
    expect(copied).toContain("raw/di\u0301a 2/x.mov");
    expect((await api.post("/api/project/archive/cancel", { path: PROJECT })).json.left).toBeNull();
    expect(await visible("exfat")).toEqual(before);
    await fs.rm(path.dirname(extra), { recursive: true });
  });

  it("a disk that is really full: it stops, and cancelling cleans up", async () => {
    opts.onBlock = undefined;
    const huge = await lab.put("raw/huge.mov", Buffer.alloc(90 * MB, 1));
    expect((await copy("exfat")).job.pause.code).toBe("no_space");
    expect((await api.post("/api/project/archive/cancel", { path: PROJECT })).json.left).toBeNull();
    expect(await visible("exfat")).toEqual([PROJECT, `${PROJECT}-2`]);
    await fs.rm(huge);
  });

  it("the system's Trash: the folder goes to the Trash of its own disk, and a symlink without what it leads to", async (t) => {
    if (await systemTrash.unavailable()) return t.skip(); // macOS older than 15
    const proj = path.join(at("apfs"), "p");
    const target = path.join(at("apfs"), "outside.txt");
    await fs.mkdir(path.join(proj, ".frameback"), { recursive: true });
    await fs.writeFile(target, "outside");
    await fs.writeFile(path.join(proj, "a.mp4"), "a");
    await fs.symlink(target, path.join(proj, "link"));
    const items = await Promise.all(["a.mp4", "link"].map(async (rel) => ({ rel, ino: (await fs.lstat(path.join(proj, rel))).ino })));
    const staged = await stage(proj, "fb-test-trash", items, { by: "cleanup", at: new Date().toISOString(), named: ["a.mp4"], log: { action: "cleanup" } });
    expect(await discard(staged, systemTrash)).toEqual({ recorded: true });
    expect(await fs.readdir(proj)).toEqual([".frameback"]);
    expect(await fs.readFile(target, "utf8")).toBe("outside");
    const trashed = await tree(path.join(at("apfs"), ".Trashes", String(process.getuid!())));
    expect(trashed).toEqual(expect.arrayContaining(["fb-test-trash/a.mp4", "fb-test-trash/link"]));
  });
});
