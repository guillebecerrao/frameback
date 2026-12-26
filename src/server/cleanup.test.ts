/** EP-009 (BL-146): what is kept, what goes to the Trash, and every reason not to touch anything. */
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeCursorFile } from "../core/presence.js";
import { resolveChainVideo } from "../core/chain.js";
import { readFreed } from "../core/space.js";
import * as S from "../core/store.js";
import { blockersOf } from "./busy.js";
import { ProjectIndex } from "./projects.js";
import { PROJECT, makeLab, tree, type Api, type Lab } from "./space.fixture.js";

const V = (n: number, dir = "entregas/reel") => `${dir}/demo_calle_reel_v0${n}.mp4`;
const OLD = "entregas/reel/anteriores";
const COVER = (n: number, l: string) => `entregas/reel/publicacion/cover-9x16/demo_calle_reel_cover-9x16_${l}_v0${n}.jpg`;
const POST = (n: number) => `entregas/reel/publicacion/post/demo_calle_reel_post_v0${n}.md`;
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 16, 0, 9, 1, 1, 0x11, 0, 0xff, 0xd9]);
const AT = "2026-11-25T10:00:00.000Z";
const url = `/api/project/cleanup?path=${PROJECT}&piece=reel`;

let lab: Lab;
let api: Api;

/** v01–v02 archived, v03 approved, v04 newer; covers v01 (two variants) and v02-a approved; texts without final. */
beforeEach(async () => {
  lab = await makeLab();
  await lab.put(V(1, OLD), "x".repeat(1000));
  await lab.put(V(2, OLD), "x".repeat(2000));
  await lab.put(`${OLD}/demo_calle_reel_v02.srt`);
  await lab.put(`${OLD}/demo_calle_reel_v02.timeline.json`, "{}");
  await lab.put(V(3));
  await lab.put(V(4));
  await lab.put("final/reel/demo_calle_reel_final.mp4", `data of ${V(3)}`); // approving copies the bytes
  await lab.put(COVER(1, "a"), JPG);
  await lab.put(COVER(1, "b"), JPG);
  await lab.put(COVER(2, "a"), JPG);
  await lab.put("final/reel/demo_calle_reel_cover-9x16_final.jpg", JPG);
  await lab.put(POST(1), "## Instagram\nhola\n");
  await lab.put(POST(2), "## Instagram\nhola 2\n");
  await lab.put("entregas/reel/Mi corte viejo.mp4");
  await lab.manifest({
    reel: {
      video: { file: "final/reel/demo_calle_reel_final.mp4", from: V(3), at: AT },
      "cover-9x16": { file: "final/reel/demo_calle_reel_cover-9x16_final.jpg", from: COVER(2, "a"), at: AT },
    },
  });
  api = await lab.serve();
});
afterEach(() => lab.close());

const plan = async () => (await api.get(url)).json;
const run = async (extra: object = {}) => api.post("/api/project/cleanup", { path: PROJECT, piece: "reel", planHash: (await plan()).planHash, confirm: true, ...extra });
const open = async (file: string) => (await api.post("/api/project/open-review", { path: PROJECT, file })).json.rid as string;
const reviewDir = (rid: string) => api.registry.get(rid)!.reviewDir;
/** A crash leaves the folder whole: it appears in one step, not under the sweep the service does when it starts. */
const leave = async (dir: string) => {
  const to = path.join(lab.proj, ".frameback/to-trash/half");
  await fs.mkdir(path.dirname(to), { recursive: true });
  await fs.rename(dir, to);
  return to;
};
const setState = async (dir: string, patch: object) => {
  const f = path.join(dir, "review.json");
  await fs.writeFile(f, JSON.stringify({ ...JSON.parse(await fs.readFile(f, "utf8")), ...patch }));
};

describe("what goes and what stays", () => {
  it("only versions before the approved one, and only of artifacts with a final", async () => {
    const p = await plan();
    expect(p.remove.map((f: { file: string }) => f.file)).toEqual([V(1, OLD), V(2, OLD), COVER(1, "a"), COVER(1, "b")]);
    expect(p.bytes).toBe(3000 + 2 * JPG.length);
    expect(p.keep.map((k: { file: string }) => k.file)).toEqual([V(3), V(4), COVER(2, "a")]);
    expect(p.noFinal).toEqual(["post"]);
    expect(p.blockers).toEqual([]);
  });

  it("one OK moves exactly those, with their paths, and the rest is untouched", async () => {
    const before = await tree(lab.proj);
    const r = await run();
    expect(r.status).toBe(200);
    expect(r.json.removed).toHaveLength(4);
    expect(await lab.trash.files()).toEqual([COVER(1, "a"), COVER(1, "b"), V(1, OLD), V(2, OLD)].sort());
    const after = (await tree(lab.proj)).filter((f) => !f.startsWith(".frameback/"));
    expect(after).toEqual(before.filter((f) => !r.json.removed.includes(f)));
    const log = await fs.readFile(path.join(lab.proj, ".frameback/project.log.ndjson"), "utf8");
    expect(JSON.parse(log)).toMatchObject({ actor: "human", principal: "local", action: "cleanup", piece: "reel" });
    expect((await plan()).remove).toEqual([]);
  });

  it("EP-010: in the dashboard the piece is the same before and after", async () => {
    const board = async () => (await api.get("/api/board")).json;
    const before = await board();
    expect(before.pieces).toMatchObject([{ id: "reel", final: { version: 3 }, cover: "final" }]);
    expect((await run()).status).toBe(200);
    const after = await board();
    expect(after).toEqual(before);
    expect(await lab.has(after.pieces[0].thumb.file)).toBe(true);
  });

  it("keeps the source of the final when the producer archived it", async () => {
    await fs.rename(path.join(lab.proj, V(3)), path.join(lab.proj, V(3, OLD)));
    expect((await plan()).remove.map((f: { version: number }) => f.version)).toEqual([1, 2, 1, 1]);
  });

  it("keeps a version approved before, one with a later choice, one a symlink leads to, and one with two names", async () => {
    await setState(reviewDir(await open(V(1, OLD))), { approvedFinal: { at: AT, file: "final/reel/x.mp4" } });
    await setState(reviewDir(await open(COVER(1, "a"))), { choice: { variant: "b", at: "2026-11-26T10:00:00.000Z" } });
    await lab.put("edit/notes.txt");
    await fs.symlink(path.join(lab.proj, V(2, OLD)), path.join(lab.proj, "edit/source.mp4"));
    expect((await plan()).remove).toEqual([]);
    await fs.rm(path.join(lab.proj, "edit/source.mp4"));
    expect((await plan()).remove.map((f: { file: string }) => f.file)).toEqual([V(2, OLD)]);
    await fs.link(path.join(lab.proj, V(2, OLD)), path.join(lab.proj, "edit/same.mp4"));
    expect((await plan()).remove).toEqual([]);
  });

  it("keeps everything when the final copy is missing, there is no final, or a review cannot be read", async () => {
    await open(V(1, OLD));
    await fs.writeFile(path.join(lab.proj, OLD, "review/demo_calle_reel_v01/review.json"), "{");
    expect((await plan()).remove.map((f: { file: string }) => f.file)).not.toContain(V(1, OLD));
    await fs.rm(path.join(lab.proj, "final/reel/demo_calle_reel_final.mp4"));
    expect((await plan()).finals).toEqual(["cover-9x16"]);
    await lab.manifest({});
    expect(await plan()).toMatchObject({ finals: [], remove: [] });
  });

  it("never a version that is itself a symlink", async () => {
    await fs.rename(path.join(lab.proj, V(1, OLD)), path.join(lab.tmp, "outside.mp4"));
    await fs.symlink(path.join(lab.tmp, "outside.mp4"), path.join(lab.proj, V(1, OLD)));
    expect((await plan()).remove.map((f: { file: string }) => f.file)).not.toContain(V(1, OLD));
    await run();
    expect(await fs.readFile(path.join(lab.tmp, "outside.mp4"), "utf8")).toHaveLength(1000);
  });
});

describe("after it", () => {
  it("the review of a removed version opens, says why, and the agent is told nothing", async () => {
    const rid = await open(V(1, OLD));
    const dir = reviewDir(rid);
    await S.createComment(dir, { anchor: { scope: "video" }, category: "cut", body: "keep me" });
    const cover = await open(COVER(1, "a"));
    const events = await fs.readFile(path.join(dir, "events.ndjson"), "utf8");
    expect((await run()).status).toBe(200);
    // a server that starts later does not know the review yet
    const fresh = await lab.serve();
    const rows = (await fresh.get(`/api/project?path=${PROJECT}`)).json.reviewables;
    expect(rows.find((x: { file: string }) => x.file === V(1, OLD))).toMatchObject({ missing: true, openable: true, freed: { by: "cleanup" } });
    const opened = await fresh.post("/api/project/open-review", { path: PROJECT, file: V(1, OLD) });
    expect(opened.status).toBe(200);
    const bundle = (await fresh.get(`/api/reviews/${opened.json.rid}`)).json;
    expect(bundle.freed).toMatchObject({ by: "cleanup" });
    expect(bundle.comments).toHaveLength(1);
    expect(bundle.videoStatus.changed).toBe(false);
    expect(bundle.versions.some((v: { isCurrent: boolean }) => v.isCurrent)).toBe(true);
    const asset = (await api.get(`/api/reviews/${cover}`)).json;
    expect(asset.asset.variants.map((v: { freed?: boolean }) => v.freed)).toEqual([true, true]);
    expect(await fs.readFile(path.join(dir, "events.ndjson"), "utf8")).toBe(events);
  });

  it("a link to a removed version is not 'repaired': the next one is shown and no event is written", async () => {
    const dir = reviewDir(await open(V(1, OLD)));
    await setState(dir, { nextVideo: "../../demo_calle_reel_v02.mp4" });
    const events = await fs.readFile(path.join(dir, "events.ndjson"), "utf8").catch(() => "");
    await run();
    expect(await resolveChainVideo(dir, "next")).toMatchObject({ rel: V(3), repaired: false });
    expect(await fs.readFile(path.join(dir, "events.ndjson"), "utf8").catch(() => "")).toBe(events);
  });

  it("a file taken back from the Trash is simply there again", async () => {
    await run();
    const [item] = await fs.readdir(lab.trash.dir);
    await fs.cp(path.join(lab.trash.dir, item, V(1, OLD)), path.join(lab.proj, V(1, OLD)));
    const rid = await open(V(1, OLD));
    expect((await api.get(`/api/reviews/${rid}`)).json.freed).toBeNull();
  });

  it("the Finder's Put Back (the whole folder to where it was) puts every file in its place", async () => {
    const before = await tree(lab.proj);
    await run();
    const [item] = await fs.readdir(lab.trash.dir);
    await fs.rename(path.join(lab.trash.dir, item), path.join(lab.proj, ".frameback/to-trash", item));
    await api.get(`/api/project?path=${PROJECT}`);
    expect((await tree(lab.proj)).filter((f) => !f.startsWith(".frameback/"))).toEqual(before);
  });
});

describe("when something fails, nothing is removed", () => {
  const intact = async (before: string[]) => expect((await tree(lab.proj)).filter((f) => !f.startsWith(".frameback/"))).toEqual(before);

  it("the Trash fails", async () => {
    const before = await tree(lab.proj);
    lab.trash.fail = new Error("boom");
    expect(await run()).toMatchObject({ status: 500, json: { code: "trash_failed" } });
    await intact(before);
    expect((await api.get(`/api/project?path=${PROJECT}`)).json.reviewables.some((r: { freed?: unknown }) => r.freed)).toBe(false);
    expect(await fs.readdir(path.join(lab.proj, ".frameback/to-trash"))).toEqual([]);
  });

  it("macOS denies it: the answer says what to do", async () => {
    const before = await tree(lab.proj);
    lab.trash.fail = Object.assign(new Error("x"), { stderr: "Operation not permitted" });
    const r = await run();
    expect(r.json.code).toBe("no_permission");
    expect(r.json.error).toMatch(/Full Disk Access/);
    await intact(before);
  });

  it("the Trash says yes but the files are still there", async () => {
    const before = await tree(lab.proj);
    lab.trash.move = async () => undefined;
    expect((await run()).status).toBe(500);
    await intact(before);
  });

  it("the files changed since the owner looked", async () => {
    const { planHash } = await plan();
    await lab.put(V(2, OLD), "another cut");
    const before = await tree(lab.proj);
    expect(await run({ planHash })).toMatchObject({ status: 409, json: { code: "plan_stale" } });
    await intact(before);
  });

  it("another final was approved since the owner looked", async () => {
    const { planHash } = await plan();
    await lab.manifest({ reel: { video: { file: "final/reel/demo_calle_reel_final.mp4", from: V(2, OLD), at: "2026-11-26T10:00:00.000Z" } } });
    expect((await run({ planHash })).json.code).toBe("plan_stale");
  });

  it("a crash half way: the next look puts the files back", async () => {
    const before = await tree(lab.proj);
    const dir = path.join(lab.tmp, "half");
    await fs.mkdir(path.join(dir, OLD), { recursive: true });
    await fs.rename(path.join(lab.proj, V(1, OLD)), path.join(dir, V(1, OLD)));
    await fs.writeFile(path.join(dir, "frameback-restore.json"), JSON.stringify({ at: AT, pid: 999_999, files: [V(1, OLD), V(2, OLD)] }));
    await leave(dir);
    await api.get(`/api/project?path=${PROJECT}`);
    await intact(before);
  });

  it("putting back never replaces a file that took its place", async () => {
    const dir = path.join(lab.tmp, "half");
    await fs.mkdir(path.join(dir, OLD), { recursive: true });
    await fs.writeFile(path.join(dir, V(1, OLD)), "older");
    await fs.writeFile(path.join(dir, "frameback-restore.json"), JSON.stringify({ at: AT, pid: 999_999, files: [V(1, OLD)] }));
    const left = await leave(dir);
    await api.get(`/api/project?path=${PROJECT}`);
    expect(await fs.readFile(path.join(lab.proj, V(1, OLD)), "utf8")).toHaveLength(1000);
    expect(await fs.readFile(path.join(left, V(1, OLD)), "utf8")).toBe("older");
  });

  it("no Trash on this computer", async () => {
    lab.trash.reason = "only on a Mac";
    expect((await plan()).unavailable).toBe("only on a Mac");
    expect(await run()).toMatchObject({ status: 501, json: { code: "unavailable" } });
  });
});

describe("review of 06c0c7d: in doubt it stays, and the truth is said", () => {
  const FINAL = { file: "final/reel/demo_calle_reel_final.mp4", from: V(3), at: AT };
  const videos = async () => (await plan()).remove.filter((f: { artifact: string }) => f.artifact === "video").map((f: { file: string }) => f.file);

  it("files that could not go back are named, with where they are; nothing says they are in the Trash, and it is tried again", async () => {
    const before = await tree(lab.proj);
    const dir = path.join(lab.proj, OLD);
    lab.trash.move = async () => {
      await fs.chmod(dir, 0o555);
      throw new Error("boom");
    };
    const r = await run();
    await fs.chmod(dir, 0o755);
    expect(r).toMatchObject({ status: 500, json: { code: "trash_failed" } });
    expect(r.json.error).not.toMatch(/Nothing was removed|back in its place/);
    expect(r.json.error).toContain("demo_calle_reel_v01.mp4");
    expect(r.json.error).toContain(".frameback/to-trash/");
    expect(await fs.readFile(path.join(lab.proj, ".frameback/freed.json"), "utf8").catch(() => "")).not.toContain("demo_calle_reel_v01.mp4");
    // same process: opening the project puts them back
    await api.get(`/api/project?path=${PROJECT}`);
    expect((await tree(lab.proj)).filter((f) => !f.startsWith(".frameback/"))).toEqual(before);
  });

  it("the service puts back what a crash left, without anybody opening the project", async () => {
    const dir = path.join(lab.tmp, "half");
    await fs.mkdir(path.join(dir, OLD), { recursive: true });
    await fs.rename(path.join(lab.proj, V(1, OLD)), path.join(dir, V(1, OLD)));
    await fs.writeFile(path.join(dir, "frameback-restore.json"), JSON.stringify({ at: AT, pid: 999_999, files: [V(1, OLD)] }));
    await leave(dir);
    await lab.serve();
    await expect.poll(() => lab.has(V(1, OLD)), { timeout: 10_000 }).toBe(true);
  });

  const FREED = () => path.join(lab.proj, ".frameback/freed.json");
  const waiting = async () => (await tree(path.join(lab.proj, ".frameback/to-trash")));

  it("cut between the Trash and the record: the review still opens, and starting the service completes it", async () => {
    const rid = await open(V(1, OLD));
    const move = lab.trash.move.bind(lab.trash);
    let note = "";
    lab.trash.move = async (abs) => {
      note = await fs.readFile(`${abs}.json`, "utf8"); // written before anything leaves
      await move(abs);
    };
    const { trashName } = (await run()).json;
    // as if it had died right after the Trash took them
    await fs.rm(FREED());
    await fs.rm(path.join(lab.proj, ".frameback/project.log.ndjson"));
    await fs.mkdir(path.join(lab.proj, ".frameback/to-trash"), { recursive: true });
    const left = path.join(lab.proj, ".frameback/to-trash", `${trashName}.json`);
    await fs.writeFile(left, JSON.stringify({ ...JSON.parse(note), pid: 999_999 }));
    api = await lab.serve();
    await expect.poll(() => fs.readFile(FREED(), "utf8").catch(() => ""), { timeout: 10_000 }).toContain("demo_calle_reel_v01.mp4");
    await expect.poll(waiting).toEqual([]);
    expect(JSON.parse(await fs.readFile(path.join(lab.proj, ".frameback/project.log.ndjson"), "utf8"))).toMatchObject({ action: "cleanup", trash: trashName, principal: "local" });
    expect(await open(V(1, OLD))).toBe(rid);
    expect((await api.get(`/api/reviews/${rid}`)).json.freed).toMatchObject({ by: "cleanup" });
  });

  it("the record cannot be written: it says so, the reviews open after a restart, and it is completed later", async () => {
    const rid = await open(V(1, OLD));
    await fs.mkdir(FREED(), { recursive: true });
    const r = await run();
    expect(r).toMatchObject({ status: 200, json: { recorded: false } });
    api = await lab.serve();
    expect(await open(V(1, OLD))).toBe(rid);
    expect((await api.get(`/api/reviews/${rid}`)).json.freed).toMatchObject({ by: "cleanup" });
    await fs.rmdir(FREED());
    await api.get(`/api/project?path=${PROJECT}`);
    expect(await fs.readFile(FREED(), "utf8")).toContain("demo_calle_reel_v01.mp4");
    expect(await waiting()).toEqual([]);
  });

  it("a file the owner took back by hand while the note waits is not written down as freed", async () => {
    await fs.mkdir(FREED(), { recursive: true });
    const { trashName } = (await run()).json;
    await fs.copyFile(path.join(lab.tmp, "trash", trashName, V(1, OLD)), path.join(lab.proj, V(1, OLD)));
    await fs.rmdir(FREED());
    await api.get(`/api/project?path=${PROJECT}`);
    expect(Object.keys(JSON.parse(await fs.readFile(FREED(), "utf8")).files)).not.toContain("demo_calle_reel_v01.mp4");
    expect(Object.keys(JSON.parse(await fs.readFile(FREED(), "utf8")).files)).toContain("demo_calle_reel_v02.mp4");
  });

  it.skipIf(process.platform === "win32")("a FIFO or a symlink where a note or freed.json would be never hangs nor counts", async () => {
    const dir = path.join(lab.proj, ".frameback/to-trash");
    await fs.mkdir(dir, { recursive: true });
    await fs.mkdir(path.join(dir, "z"));
    execFileSync("mkfifo", [path.join(dir, "x.json"), path.join(dir, "z/frameback-restore.json"), FREED()]);
    const note = path.join(lab.tmp, "note.json");
    await fs.writeFile(note, JSON.stringify({ by: "cleanup", at: AT, named: [V(9)], files: [V(9)], log: {}, pid: 999_999 }));
    await fs.symlink(note, path.join(dir, "y.json"));
    expect([...(await readFreed(lab.proj)).keys()]).toEqual([]);
    expect((await api.get(`/api/project?path=${PROJECT}`)).status).toBe(200);
  });

  it("a note of something that did not happen is dropped: nothing is called freed", async () => {
    lab.trash.fail = new Error("no");
    expect((await run()).status).toBe(500);
    expect(await waiting()).toEqual([]);
    await fs.mkdir(path.join(lab.proj, ".frameback/to-trash"), { recursive: true });
    await fs.writeFile(path.join(lab.proj, ".frameback/to-trash/x.json"), JSON.stringify({ by: "cleanup", at: AT, named: [V(1, OLD)], files: [V(1, OLD)], log: {}, pid: 999_999 }));
    await api.get(`/api/project?path=${PROJECT}`);
    expect(await waiting()).toEqual([]);
    expect(await fs.readFile(FREED(), "utf8").catch(() => "")).toBe("");
  });

  it("of the round the final came from, only its variant is called the source", async () => {
    await lab.put(COVER(2, "b"), JPG);
    const why = Object.fromEntries((await plan()).keep.map((k: { file: string; why: string }) => [k.file, k.why]));
    expect(why[COVER(2, "a")]).toBe("the final came from it");
    expect(why[COVER(2, "b")]).toMatch(/same round/);
  });

  it("a symlink to a folder protects everything under it, whatever the case of its text", async () => {
    await lab.put("edit/notes.txt");
    const link = path.join(lab.proj, "edit/src");
    for (const to of [path.join(lab.proj, OLD), path.join(lab.proj, "entregas"), "../entregas/reel/anteriores", "..", "../..", "/"]) {
      await fs.symlink(to, link);
      expect(await videos(), to).toEqual([]);
      await fs.rm(link);
    }
    const upper = path.join(lab.proj, "ENTREGAS/reel/anteriores/demo_calle_reel_v01.mp4");
    if (await fs.stat(upper).catch(() => null)) { // a disk that ignores case
      await fs.symlink(upper, link);
      expect(await videos()).toEqual([V(2, OLD)]);
      await fs.rm(link);
    }
    await fs.symlink("nowhere", link); // a broken link protects nothing
    expect(await videos()).toHaveLength(2);
  });

  it("a manifest that does not add up keeps everything and says why", async () => {
    await lab.put("entregas/yt/demo_calle_yt_v09.mp4", `data of ${V(3)}`);
    await lab.put("final/reel/copy.mp4", `data of ${V(3)}`);
    const bad: [string, object][] = [
      ["the final is a version", { ...FINAL, file: V(1, OLD) }],
      ["the final is not a _final file", { ...FINAL, file: "final/reel/copy.mp4" }],
      ["from does not exist", { ...FINAL, from: V(9) }],
      ["from is of another piece", { ...FINAL, from: "entregas/yt/demo_calle_yt_v09.mp4" }],
      ["from is another artifact", { ...FINAL, from: COVER(2, "a") }],
      ["from is not the version that was copied", { ...FINAL, from: V(2, OLD) }],
    ];
    for (const [name, video] of bad) {
      await lab.manifest({ reel: { video } });
      const p = await plan();
      expect(p.remove, name).toEqual([]);
      expect(p.keep.filter((k: { file: string }) => k.file.endsWith(".mp4")), name).toHaveLength(4);
      expect(p.finals, name).toEqual([]);
    }
  });

  it("same size but other content: found when it is about to move", async () => {
    await lab.put("final/reel/demo_calle_reel_final.mp4", `DATA of ${V(3)}`);
    expect(await run()).toMatchObject({ status: 409, json: { code: "final_differs" } });
    expect(await lab.trash.files()).toEqual([]);
  });

  it("a round sent after the first look is seen under the lock", async () => {
    const dir = reviewDir(await open(V(4)));
    const { planHash } = await plan();
    await fs.mkdir(path.join(lab.proj, ".frameback/.lock"), { recursive: true });
    const answer = run({ planHash }); // passes the first look, waits for the lock
    await new Promise((r) => setTimeout(r, 600));
    await setState(dir, { state: "submitted" });
    await fs.rm(path.join(lab.proj, ".frameback/.lock"), { recursive: true });
    expect(await answer).toMatchObject({ status: 409, json: { code: "busy" } });
    expect(await lab.trash.files()).toEqual([]);
  });

  it("a version that was the final once stays after approving another", async () => {
    await lab.manifest({});
    for (const n of [2, 3]) expect((await api.post("/api/project/final", { path: PROJECT, file: n === 2 ? V(2, OLD) : V(3) })).status).toBe(200);
    const p = await plan();
    expect(p.remove.map((f: { file: string }) => f.file)).toEqual([V(1, OLD)]);
    expect(p.keep).toContainEqual({ file: V(2, OLD), why: "it was approved as final before" });
  });

  it("no round can be sent, nor the review reopened, from a removed version", async () => {
    const rid = await open(V(1, OLD));
    await S.createComment(reviewDir(rid), { anchor: { scope: "video" }, category: "cut", body: "x" });
    expect((await run()).status).toBe(200);
    const events = await fs.readFile(path.join(reviewDir(rid), "events.ndjson"), "utf8");
    for (const a of ["submit", "reopen"]) expect(await api.post(`/api/reviews/${rid}/${a}`, undefined)).toMatchObject({ status: 409, json: { code: "file_freed" } });
    expect(await fs.readFile(path.join(reviewDir(rid), "events.ndjson"), "utf8")).toBe(events);
  });
});

describe("not while something is going on", () => {
  const refused = async (code: string) => {
    expect((await plan()).blockers.map((b: { code: string }) => b.code)).toContain(code);
    expect(await run()).toMatchObject({ status: 409, json: { code: "busy" } });
    expect(await lab.trash.files()).toEqual([]);
  };

  it("a round sent; an old one that a newer version answered does not count", async () => {
    await setState(reviewDir(await open(V(4))), { state: "submitted" });
    await refused("review_sent");
    await setState(reviewDir(await open(V(4))), { state: "delivered" });
    await setState(reviewDir(await open(V(2, OLD))), { state: "processing" });
    expect((await plan()).blockers).toEqual([]);
  });

  it("BL-141: a round the agent gives back is over; sent again, it counts again", async () => {
    const dir = reviewDir(await open(V(4)));
    for (const state of ["submitted", "processing"]) {
      await setState(dir, { state });
      await refused("review_sent");
      await S.returnReview(dir, "Nothing to change here.");
      expect((await plan()).blockers).toEqual([]);
    }
    await setState(dir, { state: "submitted" });
    await refused("review_sent");
  });

  it("BL-141: sent on the approved final itself", async () => {
    await fs.rename(path.join(lab.proj, V(4)), path.join(lab.tmp, "v04.mp4"));
    await setState(reviewDir(await open(V(3))), { state: "submitted" });
    await refused("review_sent");
  });

  it("an agent listening", async () => {
    await writeCursorFile(reviewDir(await open(V(4))), "agent", { seq: 0, kind: "watch", heartbeatAt: new Date().toISOString(), ttlMs: 20_000, startedAt: new Date().toISOString() });
    await refused("agent_listening");
  });

  it("a request pending or taken, of this piece or of none; not one of another piece, nor a finished one", async () => {
    const ask = (pieces: string[]) => api.post("/api/project/requests", { path: PROJECT, kind: "other", text: "do it", pieces });
    const other = await ask(["yt"]);
    if (other.status !== 201) throw new Error(JSON.stringify(other.json));
    expect((await plan()).blockers).toEqual([]);
    const mine = (await ask(["reel"])).json;
    await refused("agent_request");
    const status = path.join(lab.proj, "contexto/pedidos", `${mine.id}.status.json`);
    await fs.writeFile(status, JSON.stringify({ state: "picked", at: AT }));
    await refused("agent_request");
    await fs.writeFile(status, "garbage");
    await refused("agent_request");
    await fs.writeFile(status, JSON.stringify({ state: "done", at: AT }));
    expect((await plan()).blockers).toEqual([]);
    await ask([]);
    await refused("agent_request");
  });

  it("a final reopened for changes", async () => {
    await open(V(3));
    await fs.rename(path.join(lab.proj, V(4)), path.join(lab.tmp, "v04.mp4"));
    expect((await api.post("/api/project/final/reopen", { path: PROJECT, file: V(3) })).status).toBe(200);
    await refused("final_reopened");
  });

  it("a publication going out or unreadable, and an archive running", async () => {
    const dp = (await new ProjectIndex(lab.root).find(PROJECT))!;
    const ask = async (project: object, archiving = false) =>
      (await blockersOf(lab.proj, dp, { uploads: { uploadingTo: async () => true }, archiving: () => archiving, publisher: { project: async () => ({ publications: [], preparing: [], unreadable: [], ...project }) as never } }, "reel")).map((b) => b.code);
    const pub = (state: string) => ({ publications: [{ foreign: false, targets: [{ state }] }] });
    expect(await ask({})).toEqual([]); // an upload to raw/ does not matter to a piece
    for (const s of ["sending", "checking", "publishing"]) expect(await ask(pub(s))).toEqual(["publishing"]);
    for (const s of ["published", "scheduled", "failed", "cancelled"]) expect(await ask(pub(s))).toEqual([]);
    const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    const dated = (when: string, o: object = {}) => ({ publications: [{ foreign: false, when, targets: [{ state: "scheduled" }], ...o }] });
    expect(await ask(dated(at(2)))).toEqual([]);
    expect(await ask(dated(at(-2)))).toEqual(["publishing"]); // "Unconfirmed" in the Review list
    expect(await ask(dated(at(-2), { connectionMissing: true }))).toEqual([]); // nobody could ever settle it
    // a post made elsewhere and linked is done; with a failure there is nothing going out, whoever still has to look at it
    expect(await ask({ linked: [{ id: "lnk-1", piece: "reel", foreign: false, targets: [{ account: "a" }] }] })).toEqual([]);
    expect(await ask({ publications: [{ foreign: false, targets: [{ state: "failed", error: { code: "closed_by_owner" } }, { state: "published" }] }] })).toEqual([]);
    expect(await ask({ publications: [{ foreign: false, targets: [{ state: "checking", error: { code: "unconfirmed" } }, { state: "published" }] }] })).toEqual(["publishing"]);
    expect(await ask({ preparing: ["r1"] })).toEqual(["publishing"]);
    expect(await ask({ unreadable: ["x.json"] })).toEqual(["publishing"]);
    expect(await ask({}, true)).toEqual(["archiving"]);
  });
});

describe("only the owner, only from the page", () => {
  it("a call without Origin (an agent, a script) or without the confirmation is refused", async () => {
    const { planHash } = await plan();
    const body = { path: PROJECT, piece: "reel", planHash, confirm: true };
    expect((await api.post("/api/project/cleanup", body, {})).status).toBe(403);
    expect((await api.post("/api/project/cleanup", { ...body, confirm: false })).status).toBe(400);
    expect((await api.post("/api/project/cleanup", body, { Origin: "http://evil.example" })).status).toBe(403);
    expect(await lab.trash.files()).toEqual([]);
  });

  it("neither the CLI nor MCP knows about it", async () => {
    for (const dir of ["cli", "mcp"]) {
      const abs = path.join(__dirname, "..", dir);
      for (const f of await tree(abs)) if (!f.endsWith(".test.ts")) expect(await fs.readFile(path.join(abs, f), "utf8"), f).not.toMatch(/project\/(cleanup|archive)|\/api\/archive|cleanup\.js|archive\.js|trash\.js/);
    }
  });
});
