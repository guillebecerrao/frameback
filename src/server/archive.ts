/**
 * EP-009 (BL-147): archive a project on another disk. The copy runs here, in the server; the page only starts it, watches it,
 * stops it and resumes it. Nothing of the project is touched: freeing its space is a separate step (archive-release.ts).
 *
 * - It deletes only what this copy wrote: its own temporary, and files that still are as it left them, reached through plain folders
 *   inside the folder that carries our mark. In doubt nothing is deleted, and the owner is told what is left.
 * - It writes in a folder of its own, `<project>.copying-<id>`, that carries our mark, and gives it the project's name only
 *   when every file was copied, read back from the disk and found equal (SHA-256). An existing folder is never written into.
 * - The folder is created once. If the disk goes away it is never created again, so nothing lands on the Mac's own disk.
 * - It stops (and can resume) when the disk is full or gone, an agent or an upload starts working in the project, or the server
 *   restarts. What was copied and did not change is not copied again.
 * - A file that changes while it is copied, or before its copy was checked, is copied again; if it keeps changing it stops.
 * - Symlinks: never followed. They are written down in the manifest of the copy (`frameback-archive.json`).
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as FS } from "node:fs";
import path from "node:path";
import { ARCHIVE_PARTS, childEnv, type ArchiveCopies, type ArchiveJobView, type ArchivePart, type ArchiveParts, type ArchiveState, type DiscoveredProject } from "../core/index.js";
import { COPY_MANIFEST, CopyNames, portable, readContents, readManifest, type ProjectContents, type SourceFile } from "./archive-plan.js";
import { CHUNK, hashFile, readPlain, uncache } from "./hash-file.js";
import { Journal, newId, readState, sameFile, startedOf, suffixOf, updateState, type Archived, type Copied, type Job } from "./archive-store.js";
import { blockersOf, type BusyDeps } from "./busy.js";
import { DISK_PERMISSION_HELP, destinationProblem, findDisk, freeBytes, openFolder, type DiskRoot, type Disks } from "./disks.js";
import { lane } from "./disk-lane.js";
import * as finals from "./finals.js";
import { FinalError, NO_LINK, appendLog, withProjectLock } from "./finals.js";
import { isPermissionError, putBackStaged } from "./trash.js";
import * as walks from "./walk.js";
import { linkTarget } from "./walk.js";

// everything on disks, one at a time (disk-lane.ts)
const fsp = lane.fs;
const fsyncDir = lane.wrap(finals.fsyncDir);
const lstatOrNull = lane.wrap(finals.lstatOrNull);
const plainDir = lane.wrap(finals.plainDir);
const writeFileSynced = lane.wrap(finals.writeFileSynced);
const rmdirIfEmpty = lane.wrap(walks.rmdirIfEmpty);

/** Free space that must remain on the disk of the copy. */
const FREE_MARGIN = 256 * 1024 ** 2;
/** Times it goes over the project when files keep changing. */
const ROUNDS = 4;
/** Files taken out of memory at once, before reading them back. */
const READ_BATCH = 100;
/** This process, to tell its copies from another's. */
const TOKEN = randomBytes(8).toString("hex");
let startedAt: Promise<string | null> | null = null;
const thisRunner = async (): Promise<Job["runner"]> => ({ pid: process.pid, started: await (startedAt ??= startedOf(process.pid)), at: Date.now(), token: TOKEN });

export interface ArchiveOptions {
  /** tests: free bytes and block size of the destination */
  freeBytes?: (dir: string) => Promise<{ free: number; block: number }>;
  /** tests: pretend the disk only takes portable names */
  simpleNames?: boolean;
  /** how often it looks whether something forbids going on (ms) */
  lookEveryMs?: number;
  /** tests: called after every block written or read back; may throw */
  onBlock?: (phase: "copying" | "checking", rel: string) => Promise<void> | void;
  /** tests: takes files out of this computer's memory; returns those it could (hash-file.ts) */
  uncache?: (files: string[]) => Promise<Set<string>>;
  /** tests: called when freeing, after a copy was read again */
  onReread?: (rel: string) => Promise<void> | void;
}

class Pause extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}
class Cancelled extends Error {}

type Project = { abs: string; dp: DiscoveredProject };
interface Running {
  job: Job;
  cancel: boolean;
  ended: Promise<void>;
}
interface Target {
  parent: string;
  tmp: string;
  dev: number;
}

const sum = (files: { size: number }[]) => files.reduce((n, f) => n + f.size, 0);

export class ArchiveManager {
  private readonly running = new Map<string, Running>();

  constructor(
    readonly disks: Disks,
    /** real path of the projects root, where a copy must not go */
    private readonly projectsRoot: string,
    private readonly busy: BusyDeps,
    readonly opts: ArchiveOptions = {},
  ) {}

  /** The next reading of those it returns comes from their disk. */
  async uncache(files: string[]): Promise<Set<string>> {
    try {
      return await (this.opts.uncache ?? uncache)(files);
    } catch (e) {
      process.stderr.write(`frameback: files could not be taken out of memory: ${(e as Error).message}\n`);
      return new Set(); // not one is certain
    }
  }

  /** Where each copy is now. */
  async copies({ abs }: Project): Promise<ArchiveCopies> {
    const { copies } = await readState(await fsp.realpath(abs));
    const out: ArchiveCopies["copies"] = {};
    const disks = copies.length ? await this.disks.list() : [];
    for (const c of copies) {
      const d = disks.find((x) => x.id === c.diskId);
      out[c.id] = !d || d.problem ? "disconnected" : await isThere(d, c).then((y) => (y ? "there" : "missing"), () => "unknown" as const);
    }
    return { copies: out };
  }

  isRunning(projectReal: string): boolean {
    return this.running.has(projectReal);
  }

  /** A copy of this or of another Frameback of this computer. */
  private async isActive(projectReal: string, job: Job | null): Promise<boolean> {
    return this.isRunning(projectReal) || (!!job && isElsewhere(job));
  }

  /** A copy that is stopping is over in a moment: whoever reads "paused" can resume it at once. */
  private async settle(projectReal: string): Promise<void> {
    const run = this.running.get(projectReal);
    if (run?.job.phase === "paused") await run.ended;
  }

  async state({ abs }: Project): Promise<ArchiveState> {
    const projectReal = await fsp.realpath(abs);
    await this.settle(projectReal);
    const unavailable = this.disks.unavailable();
    const waiting = await putBackStaged(projectReal);
    let s;
    try {
      s = await readState(projectReal);
    } catch (e) {
      if (!(e instanceof FinalError)) throw e;
      return { unavailable, job: null, archived: null, earlier: [], waiting, problem: e.message };
    }
    const job = this.running.get(projectReal)?.job ?? s.job;
    let view: ArchiveJobView | null = null;
    if (job) {
      const stopped = job.phase !== "paused" && !(await this.isActive(projectReal, job));
      const { id, startedAt, disk, parts, files, bytes } = job;
      view = {
        id, startedAt, disk, parts, files, bytes,
        folder: [job.folder, job.finalName ?? job.tmpName].filter(Boolean).join("/"),
        phase: stopped ? "paused" : this.running.get(projectReal)?.cancel ? "cancelling" : job.phase,
        pause: stopped ? { code: "restart", message: "Frameback was restarted during the copy. Press Resume: what was already copied is kept." } : job.pause,
      };
    }
    const [archived = null, ...earlier] = s.copies.map(({ diskId: _id, ...info }) => info).reverse();
    return { unavailable, job: view, archived, earlier, waiting, problem: null };
  }

  async parts({ abs, dp }: Project): Promise<ArchiveParts> {
    const projectReal = await fsp.realpath(abs);
    const [contents, blockers] = await Promise.all([readContents(projectReal, dp), blockersOf(abs, dp, this.busy)]);
    const outsideLinks: string[] = [];
    for (const l of contents.links) if ((await linkTarget(projectReal, l.rel)).inside === null) outsideLinks.push(l.rel);
    return {
      blockers,
      outsideLinks,
      parts: ARCHIVE_PARTS.map((part) => {
        const files = contents.files.filter((f) => f.part === part);
        const names = [...new Set(files.map((f) => f.rel.split("/")[0]))];
        return { part, files: files.length, bytes: sum(files), names: names.slice(0, 8) };
      }).filter((p) => p.files > 0),
    };
  }

  // --------------------------------------------------------- start, stop, resume ----

  async start(project: Project, input: { disk: string; folder: string; parts: ArchivePart[]; principal: string }): Promise<void> {
    const projectReal = await fsp.realpath(project.abs);
    const unavailable = this.disks.unavailable();
    if (unavailable) throw new FinalError(501, "unavailable", unavailable);
    if ((await readState(projectReal)).job || this.isRunning(projectReal)) throw new FinalError(409, "busy", "this project already has a copy under way: resume it or cancel it first");
    await this.refuseIfBusy(project);
    const disk = await findDisk(this.disks, input.disk);
    if (!disk) throw new FinalError(404, "disk_gone", "that disk is not connected any more");
    const { abs: parent, segments } = await openFolder(disk, input.folder);
    const problem = await destinationProblem(parent, this.projectsRoot, disk);
    if (problem) throw new FinalError(409, "bad_destination", problem);
    const chosen = (await readContents(projectReal, project.dp)).files.filter((f) => input.parts.includes(f.part));
    if (!chosen.length) throw new FinalError(400, "invalid_request", "there is nothing to copy in what you chose");
    await this.assertSpace(parent, chosen).catch((e: unknown) => {
      throw e instanceof Pause ? new FinalError(507, e.code, e.message) : e;
    });
    const id = newId();
    const job: Job = {
      id, principal: input.principal, startedAt: new Date().toISOString(),
      parts: ARCHIVE_PARTS.filter((p) => input.parts.includes(p)), diskId: disk.id, disk: disk.name, folder: segments.join("/"),
      tmpName: `${portable(path.posix.basename(project.dp.path))}${suffixOf(id)}`, ready: false, finalName: null, simple: false, phase: "copying", pause: null,
      files: { done: 0, total: chosen.length }, bytes: { done: 0, total: sum(chosen) }, runner: await thisRunner(),
    };
    await this.launch(project, projectReal, job, true);
  }

  async resume(project: Project): Promise<void> {
    const projectReal = await fsp.realpath(project.abs);
    await this.settle(projectReal);
    const { job } = await readState(projectReal);
    if (!job) throw new FinalError(409, "nothing_to_resume", "there is no copy to resume");
    if (await this.isActive(projectReal, job)) throw new FinalError(409, "busy", "the copy is already running");
    await this.refuseIfBusy(project);
    await this.launch(project, projectReal, { ...job, phase: "copying", pause: null, runner: await thisRunner() }, false);
  }

  /** Stops it and removes what it had copied, only the files it wrote. `left`: the folder it could not clean. */
  async cancel(project: Project): Promise<{ left: string | null }> {
    const projectReal = await fsp.realpath(project.abs);
    const run = this.running.get(projectReal);
    if (run) {
      run.cancel = true;
      await run.ended;
    }
    const { job } = await readState(projectReal);
    if (!job) return { left: null }; // it finished first
    if (await this.isActive(projectReal, job)) throw new FinalError(409, "busy", "another Frameback of this computer is making this copy: cancel it there");
    const journal = await Journal.open(projectReal, job.id);
    const folder = [job.folder, job.tmpName].filter(Boolean).join("/");
    let left: string | null = folder;
    try {
      if (!job.ready) {
        const tmp = path.join(await this.parentOf(job), job.tmpName);
        if (!(await lstatOrNull(tmp)) || ((await clearHalfMade(tmp, job)) && (await rmdirIfEmpty(tmp)))) left = null;
      } else if (!journal.tampered) {
        const t = await this.target(job);
        for (const e of journal.entries.values()) await removeOurs(t, e);
        await fsp.unlink(path.join(t.tmp, COPY_MANIFEST)); // `target` read our id in it
        await removeEmpty(t.tmp, partName(job));
        if (!(await lstatOrNull(t.tmp))) left = null;
      }
    } catch {
      /* it stays, and that is said */
    }
    await updateState(projectReal, (s) => {
      if (s.job?.id === job.id) s.job = null;
    });
    await journal.remove();
    return { left };
  }

  private async refuseIfBusy({ abs, dp }: Project): Promise<void> {
    const blockers = await blockersOf(abs, dp, this.busy);
    if (blockers.length) throw new FinalError(409, "busy", blockers[0].message, { blockers });
  }

  private async launch(project: Project, projectReal: string, job: Job, fresh: boolean): Promise<void> {
    if (this.isRunning(projectReal)) throw new FinalError(409, "busy", "the copy is already running");
    let end!: () => void;
    const run: Running = { job, cancel: false, ended: new Promise((r) => (end = r)) };
    this.running.set(projectReal, run);
    try {
      await withProjectLock(projectReal, async () => {
        const now = (await readState(projectReal)).job;
        if (fresh ? now : now?.id !== job.id || (await isElsewhere(now))) throw new FinalError(409, "busy", "this project already has a copy under way");
        await updateState(projectReal, (s) => void (s.job = job));
      });
    } catch (e) {
      this.running.delete(projectReal);
      end();
      throw e;
    }
    void (async () => {
      const awake = keepAwake();
      try {
        await this.run(project, projectReal, run);
      } catch (e) {
        job.phase = "paused";
        job.pause = e instanceof Cancelled ? { code: "cancelled", message: "Cancelled" } : this.pauseOf(e, job);
        await this.save(projectReal, job).catch(() => undefined);
      } finally {
        awake();
        this.running.delete(projectReal);
        end();
      }
    })();
  }

  /** Writes the job down, unless another Frameback took it. */
  private async save(projectReal: string, job: Job): Promise<void> {
    await updateState(projectReal, (s) => {
      if (s.job?.id !== job.id || s.job.runner.token !== TOKEN) throw new Pause("busy", "Another Frameback of this computer took this copy over.");
      s.job = job;
    });
  }

  private pauseOf(e: unknown, job: Job): { code: string; message: string } {
    if (e instanceof Pause || e instanceof FinalError) return { code: e.code, message: e.message };
    const code = (e as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOSPC" || code === "EDQUOT") return { code: "no_space", message: `“${job.disk}” is full. Make room there and press Resume, or cancel.` };
    if (code === "EFBIG") return { code: "too_big", message: `“${job.disk}” cannot hold files over 4 GB (it is formatted as FAT32). Cancel, and choose another disk or one formatted as APFS or exFAT.` };
    if (isPermissionError(e)) return { code: "no_permission", message: DISK_PERMISSION_HELP };
    if (code === "EROFS") return { code: "read_only", message: `“${job.disk}” became read-only.` };
    process.stderr.write(`frameback: archive stopped: ${e instanceof Error ? e.stack : String(e)}\n`);
    return { code: "error", message: `The copy stopped (${code || "unexpected error"}). Check that “${job.disk}” is connected and press Resume.` };
  }

  // ---------------------------------------------------------------------- the copy ----

  /** Where the unfinished copy is now. Never creates anything. */
  private async target(job: Job): Promise<Target> {
    const parent = await this.parentOf(job);
    const tmp = path.join(parent, job.finalName && !(await lstatOrNull(path.join(parent, job.tmpName))) ? job.finalName : job.tmpName);
    const st = await lstatOrNull(tmp);
    if (!st?.isDirectory() || (await readManifest(tmp))?.id !== job.id) throw new Pause("copy_missing", `The unfinished copy is not on “${job.disk}” any more. Cancel and start again.`);
    return { parent, tmp, dev: st.dev };
  }

  /** The folder the owner chose. */
  private async parentOf(job: Job): Promise<string> {
    const disk = await findDisk(this.disks, job.diskId);
    if (!disk) throw new Pause("disk_gone", `“${job.disk}” is not connected. Connect it and press Resume.`);
    return (await openFolder(disk, job.folder).catch((e: unknown) => {
      if (e instanceof FinalError) throw new Pause("copy_missing", `The folder of the copy is not on “${job.disk}” any more. Cancel and start again.`);
      throw e;
    })).abs;
  }

  /** Its name was written down before: after a cut in here, the same folder is used if it holds nothing else. */
  private async create(projectReal: string, job: Job): Promise<void> {
    const tmp = path.join(await this.parentOf(job), job.tmpName);
    await fsp.mkdir(tmp).catch(async (e: NodeJS.ErrnoException) => {
      if (e.code !== "EEXIST") throw e;
      if (!(await clearHalfMade(tmp, job))) throw new Pause("in_the_way", `“${job.tmpName}” on “${job.disk}” holds files that Frameback did not write. Cancel and start again.`);
    });
    const mark = path.join(tmp, COPY_MANIFEST);
    await fsp.writeFile(mark, markOf(job), { flag: "wx" });
    // a disk without hard links is a simple one (exFAT, FAT): it gets names every computer takes
    const probe = path.join(tmp, PROBE);
    job.simple = this.opts.simpleNames ?? (await fsp.link(mark, probe).then(() => false, (e: NodeJS.ErrnoException) => NO_LINK.has(e.code ?? "")));
    if (!job.simple) await fsp.unlink(probe).catch(() => undefined);
    job.ready = true;
    await this.save(projectReal, job);
  }

  private async assertSpace(dir: string, files: { size: number }[]): Promise<void> {
    const { free, block } = await (this.opts.freeBytes ?? freeBytes)(dir);
    const needed = files.reduce((n, f) => n + Math.ceil(f.size / block) * block, 0) + FREE_MARGIN;
    if (needed > free) throw new Pause("no_space", `There is not enough room: the copy needs ${gb(needed)} and the disk has ${gb(free)} free.`);
  }

  private async run(project: Project, projectReal: string, run: Running): Promise<void> {
    const { job } = run;
    if (!job.ready) await this.create(projectReal, job);
    const t = await this.target(job);
    const journal = await Journal.open(projectReal, job.id);
    if (journal.tampered) throw new Pause("tampered", "The record of this copy was changed by something else, so Frameback does not rely on it. Cancel and start again.");
    const names = new CopyNames(job.simple);
    for (const e of journal.entries.values()) names.know(e.src, e.dst);
    if (path.basename(t.tmp) === job.finalName) return this.finish(projectReal, job, t); // it stopped right after the last rename

    // what is not on the disk as it was left (a cancel cut half way, someone deleted it) is copied again
    for (const e of [...journal.entries.values()]) {
      if (!(await isOurs(t, e))) await journal.forget(e.src);
    }

    let looked = Date.now();
    let saved = 0;
    const look = async () => {
      if (run.cancel) throw new Cancelled();
      const now = Date.now();
      if (now - saved > 5000) {
        saved = now;
        job.runner = { ...job.runner, at: now };
        await this.save(projectReal, job);
      }
      if (now - looked < (this.opts.lookEveryMs ?? 15_000)) return;
      const blockers = await blockersOf(project.abs, project.dp, this.busy);
      if (blockers.length) throw new Pause("busy", `${blockers[0].message} Then press Resume.`);
      looked = Date.now();
    };
    const step = (phase: "copying" | "checking", rel: string) => async (bytes: number) => {
      job.bytes.done += bytes;
      await this.opts.onBlock?.(phase, rel);
      await look();
    };
    const stillThere = async () => {
      const st = await lstatOrNull(t.tmp).catch(() => null);
      if (!st?.isDirectory() || st.dev !== t.dev) throw new Pause("disk_gone", `“${job.disk}” was disconnected. Connect it and press Resume: what was already copied is kept.`);
    };
    const onDisk = async <T>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (e) {
        if (!(e instanceof Pause) && !(e instanceof Cancelled)) await stillThere(); // a disk pulled out gives any error: name the cause
        throw e;
      }
    };

    const failed = new Map<string, number>();
    let contents!: ProjectContents;
    for (let round = 0; ; round++) {
      contents = await readContents(projectReal, project.dp);
      const chosen = contents.files.filter((f) => job.parts.includes(f.part));
      const todo: SourceFile[] = [];
      for (const f of chosen) {
        const e = journal.entries.get(f.rel);
        if (!e || !sameFile(e, f)) todo.push(f);
      }
      const unchecked = [...journal.entries.values()].filter((e) => !e.checked).length;
      if (!todo.length && !unchecked) break;
      if (round === ROUNDS) throw new Pause("changing", `Some files keep changing (${todo[0]?.rel ?? ""}). Close what is using them and press Resume.`);

      job.phase = "copying";
      const redo = new Set(todo.map((f) => f.rel));
      const kept = chosen.filter((f) => !redo.has(f.rel));
      job.files = { done: kept.length, total: chosen.length };
      job.bytes = { done: sum(kept), total: sum(chosen) };
      await this.assertSpace(t.tmp, todo);
      for (const f of todo) {
        const before = job.bytes.done;
        await onDisk(async () => {
          await stillThere();
          await look();
          await this.copyFile(projectReal, job, t, journal, names, f, step("copying", f.rel));
        });
        job.bytes.done = before + f.size;
        job.files.done++;
      }

      // every file was forced to the disk when it was written; now the folders that name them
      job.phase = "checking";
      const all = [...journal.entries.values()];
      await onDisk(async () => {
        for (const dir of new Set(all.filter((e) => !e.checked).map((e) => path.posix.dirname(e.dst)))) await fsyncDir(path.join(t.tmp, dir));
      });
      const done = all.filter((e) => e.checked);
      job.files = { done: done.length, total: all.length };
      job.bytes = { done: sum(done), total: sum(all) };
      const pending = all.filter((e) => !e.checked);
      let uncached = new Set<string>();
      for (const [i, e] of pending.entries()) {
        if (i % READ_BATCH === 0) uncached = await onDisk(() => this.uncache(pending.slice(i, i + READ_BATCH).map((x) => path.join(t.tmp, x.dst))));
        const before = job.bytes.done;
        await onDisk(async () => {
          await stillThere();
          await look();
          const dst = path.join(t.tmp, e.dst);
          const equal = (await isOurs(t, e)) && (await hashFile(dst, step("checking", e.src))) === e.sha256;
          const src = await lstatOrNull(path.join(projectReal, e.src));
          if (equal && (!src || sameFile(src, e))) return journal.checked(e.src, uncached.has(dst));
          if (!equal) {
            failed.set(e.src, (failed.get(e.src) ?? 0) + 1);
            if (failed.get(e.src)! > 1) throw new Pause("bad_copy", `The copy of ${e.src} on “${job.disk}” is not equal to the original, twice. The disk may be failing: use another one.`);
            if (!src) throw new Pause("bad_copy", `The copy of ${e.src} on “${job.disk}” is damaged and the original is not in the project any more.`);
          }
          await removeOurs(t, e); // damaged or out of date: the next round makes it again
          await journal.forget(e.src);
        });
        job.bytes.done = before + e.size;
        job.files.done++;
      }
    }

    await this.refuseLate(project);
    await onDisk(stillThere);
    await onDisk(() => this.writeManifest(project, projectReal, job, t, journal, contents));
    // a name that exists is never written into, nor renamed over
    const wanted = job.tmpName.slice(0, -suffixOf(job.id).length);
    let name = wanted;
    for (let n = 2; await lstatOrNull(path.join(t.parent, name)); n++) name = `${wanted}-${n}`;
    job.finalName = name;
    await this.save(projectReal, job);
    await onDisk(() => fsp.rename(t.tmp, path.join(t.parent, name)));
    await fsyncDir(t.parent);
    await this.finish(projectReal, job, t);
  }

  private async refuseLate(project: Project): Promise<void> {
    const blockers = await blockersOf(project.abs, project.dp, this.busy);
    if (blockers.length) throw new Pause("busy", `${blockers[0].message} Then press Resume.`);
  }

  /** Copies one file. Returns without writing it down when the file changed or went away meanwhile: the next round sees it. */
  private async copyFile(projectReal: string, job: Job, t: Target, journal: Journal, names: CopyNames, f: SourceFile, step: (bytes: number) => Promise<void>): Promise<void> {
    let rel = names.of(f.rel);
    const earlier = journal.entries.get(f.rel);
    if (earlier) {
      await removeOurs(t, earlier); // our copy of an earlier state of the same file
      await journal.forget(f.rel);
    }
    // one folder at a time, from the copy's own: never a path that could be somewhere else
    let dir = t.tmp;
    for (const seg of rel.split("/").slice(0, -1)) {
      dir = path.join(dir, seg);
      await fsp.mkdir(dir).catch((e: NodeJS.ErrnoException) => (e.code === "EEXIST" ? undefined : Promise.reject(e)));
      const st = await fsp.lstat(dir);
      if (!st.isDirectory() || st.dev !== t.dev) throw new Pause("in_the_way", `“${seg}” is not a folder in the copy: something with that name, or with one “${job.disk}” takes for the same, is in the way (${f.rel}). Cancel and start again.`);
    }
    const part = path.join(dir, partName(job));
    await unlinkIfThere(part);
    const input = await fsp.open(path.join(projectReal, f.rel), FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? null : Promise.reject(e)));
    if (!input) return;
    try {
      if (!sameFile(await input.stat(), f)) return;
      const out = await fsp.open(part, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o644);
      const hash = createHash("sha256");
      let pos = 0;
      try {
        const buf = Buffer.allocUnsafe(CHUNK);
        for (;;) {
          const { bytesRead } = await input.read(buf, 0, buf.length, pos);
          if (!bytesRead) break;
          hash.update(buf.subarray(0, bytesRead));
          for (let off = 0; off < bytesRead; ) off += (await out.write(buf, off, bytesRead - off, pos + off)).bytesWritten;
          pos += bytesRead;
          await step(bytesRead);
        }
        if (pos === f.size) await out.utimes(new Date(), new Date(f.mtimeMs)).catch(() => undefined);
        await out.sync(); // on a Mac Node asks for F_FULLFSYNC: out of the disk's own memory too
      } finally {
        await out.close();
      }
      if (pos !== f.size || !sameFile(await input.stat(), f)) return void (await unlinkIfThere(part));
      const sha256 = hash.digest("hex");
      // something has that name, or one this disk takes for the same: never replaced. Equal and written down by nobody = ours,
      // from a stop between the rename and the journal; else this file gets another name
      for (let there; (there = await lstatOrNull(path.join(t.tmp, rel))); rel = names.clash(f.rel))
        if (there.isFile() && there.size === pos && Math.abs(there.mtimeMs - f.mtimeMs) <= 2000 && !(await isWrittenDown(t, journal, there.ino)) && (await hashFile(path.join(t.tmp, rel))) === sha256) break;
      const dst = path.join(t.tmp, rel);
      if (await lstatOrNull(dst)) await unlinkIfThere(part);
      else await fsp.rename(part, dst);
      await journal.copied({ src: f.rel, dst: rel, size: f.size, mtimeMs: f.mtimeMs, ctimeMs: f.ctimeMs, ino: f.ino, sha256, dstMtimeMs: (await fsp.lstat(dst)).mtimeMs });
    } finally {
      await input.close();
    }
  }

  // ------------------------------------------------------------------- the manifest ----

  /** Readable by a person, one entry per line. Replaces our mark in one step. */
  private async writeManifest(project: Project, projectReal: string, job: Job, t: Target, journal: Journal, contents: ProjectContents): Promise<void> {
    const present = new Set(contents.files.map((f) => f.rel));
    const files = [...journal.entries.values()].sort((a, b) => (a.src < b.src ? -1 : 1));
    const dirs = new Set<string>();
    for (const f of files) for (let d = path.posix.dirname(f.src); d !== "." && !dirs.has(d); d = path.posix.dirname(d)) dirs.add(d);
    const links = [];
    for (const l of contents.links) {
      if (!job.parts.includes(l.part)) continue;
      const { text, inside } = await linkTarget(projectReal, l.rel);
      const copied = inside !== null && (journal.entries.has(inside) || dirs.has(inside));
      links.push({ path: l.rel, target: inside ?? text, inside: inside !== null, ...(inside !== null ? { targetCopied: copied } : {}) });
    }
    const list = (items: unknown[]) => (items.length ? `[\n${items.map((i) => `    ${JSON.stringify(i)}`).join(",\n")}\n  ]` : "[]");
    const fromDisk = files.every((f) => f.fromDisk);
    const head = {
      kind: "frameback.archive", schemaVersion: 1, id: job.id, state: "checked", project: path.posix.basename(project.dp.path), archivedAt: new Date().toISOString(), parts: job.parts, readFromDisk: fromDisk,
      note: `Made by Frameback. ${fromDisk ? "Every file below was read back from this disk and its SHA-256 is the one of the original." : "Every file below was read back and its SHA-256 is the one of the original, but the computer may have answered from its memory and not from this disk."} \`copiedAs\`: its name here, when the disk could not take the original one. \`links\` are written down, not copied. \`leftOut\`: files of the project that are NOT in this copy.`,
      totals: { files: files.length, bytes: sum(files) },
    };
    const body = [
      ...Object.entries(head).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`),
      `  "files": ${list(files.map((f) => ({ path: f.src, ...(f.dst === f.src ? {} : { copiedAs: f.dst }), size: f.size, sha256: f.sha256, modified: new Date(f.mtimeMs).toISOString(), ...(present.has(f.src) ? {} : { goneFromProject: true }) })))}`,
      `  "links": ${list(links)}`,
      `  "leftOut": ${list(contents.skipped)}`,
    ];
    await writeFileSynced(path.join(t.tmp, COPY_MANIFEST), `{\n${body.join(",\n")}\n}\n`);
  }

  private async finish(projectReal: string, job: Job, t: Target): Promise<void> {
    const m = await readManifest(path.join(t.parent, job.finalName!));
    if (!m) throw new Pause("copy_missing", `The copy is not on “${job.disk}” any more. Cancel and start again.`);
    const archived: Archived = {
      id: job.id, at: m.archivedAt, diskId: job.diskId, disk: job.disk, folder: [job.folder, job.finalName].filter(Boolean).join("/"), parts: job.parts,
      files: m.files.size, bytes: sum([...m.files.values()]), outsideLinks: [...m.links.values()].filter((l) => !l.inside).length, skipped: m.leftOut.length, fromDisk: m.fromDisk, released: [],
    };
    // the earlier copies and their journals stay: one of them may hold the only copy of the originals
    await updateState(projectReal, (s) => {
      s.job = null;
      if (!s.copies.some((c) => c.id === archived.id)) s.copies.push(archived);
    });
    await withProjectLock(projectReal, (fb) => appendLog(fb, { at: archived.at, actor: "human", principal: job.principal, action: "archive", disk: job.disk, folder: archived.folder, parts: job.parts, files: archived.files, bytes: archived.bytes })).catch(() => undefined);
  }
}

const partName = (job: Job) => `.frameback-${job.id.slice(0, 8)}.part`;
const gb = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.ceil(n / 1024 ** 2)} MB`);

/** Its folder is there with our mark: the first lines of the manifest say whose it is. */
async function isThere(d: DiskRoot, c: Archived): Promise<boolean> {
  let abs: string;
  try {
    abs = (await openFolder(d, c.folder)).abs;
  } catch (e) {
    if (e instanceof FinalError && e.status !== 503) return false;
    throw e;
  }
  const fh = await fsp.open(path.join(abs, COPY_MANIFEST), FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? null : Promise.reject(e)));
  if (!fh) return false;
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(4096), 0, 4096, 0);
    return buffer.toString("utf8", 0, bytesRead).includes(`"id": "${c.id}"`);
  } finally {
    await fh.close();
  }
}

const PROBE = ".frameback-probe";
const markOf = (job: Job) => JSON.stringify({ kind: "frameback.archive", id: job.id, state: "copying", note: "Frameback is copying a project here. Do not use it yet." }, null, 2) + "\n";

/** Another Frameback of this computer is making this copy: its process is alive and is the same one, however old its last sign. */
async function isElsewhere(job: Job): Promise<boolean> {
  const { pid, started, token } = job.runner;
  if (job.phase === "paused" || token === TOKEN) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  const now = await startedOf(pid);
  return !now || !started || now === started;
}

const unlinkIfThere = (file: string) => fsp.unlink(file).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? undefined : Promise.reject(e)));

/** The file is where this copy left it, as it left it, reached through plain folders. */
async function isOurs(t: Target, e: Copied): Promise<boolean> {
  const dir = path.posix.dirname(e.dst);
  if (dir !== "." && !(await plainDir(t.tmp, dir, false).catch(() => null))) return false;
  const st = await lstatOrNull(path.join(t.tmp, e.dst));
  return !!st?.isFile() && st.dev === t.dev && st.size === e.size && st.mtimeMs === e.dstMtimeMs;
}
async function isWrittenDown(t: Target, journal: Journal, ino: number): Promise<boolean> {
  for (const e of journal.entries.values()) if ((await lstatOrNull(path.join(t.tmp, e.dst)))?.ino === ino) return true;
  return false;
}
async function removeOurs(t: Target, e: Copied): Promise<void> {
  if (await isOurs(t, e)) await unlinkIfThere(path.join(t.tmp, e.dst));
}

/** A folder cut while it was being made: takes away our mark and our probe, also half written. False = it holds something else. */
async function clearHalfMade(tmp: string, job: Job): Promise<boolean> {
  if (!(await lstatOrNull(tmp))?.isDirectory()) return false;
  const own = [COPY_MANIFEST, PROBE];
  const names = (await fsp.readdir(tmp)).filter((n) => !own.some((o) => n === `._${o}`)); // macOS keeps one beside each file on exFAT, and takes it away with it
  for (const n of names) if (!own.includes(n) || !markOf(job).startsWith(await readPlain(path.join(tmp, n)).catch(() => "\0"))) return false;
  for (const n of names) await fsp.unlink(path.join(tmp, n));
  return true;
}

/** The folders left empty, and the file that was being written (`part`, our own name). */
async function removeEmpty(dir: string, part: string): Promise<void> {
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    if (e.isDirectory()) await removeEmpty(path.join(dir, e.name), part);
    else if (e.name === part) await unlinkIfThere(path.join(dir, part));
  }
  await rmdirIfEmpty(dir);
}

/** Keeps a Mac from sleeping (the screen may turn off) while this process copies. Best effort. */
export function keepAwake(): () => void {
  if (process.platform !== "darwin") return () => undefined;
  const p = spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore", env: childEnv() });
  p.on("error", () => undefined);
  p.unref();
  return () => void p.kill();
}
