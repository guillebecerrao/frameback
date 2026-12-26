/**
 * EP-009: the only way Frameback takes the owner's files out of a project, and it is never a deletion: they go to the
 * computer's Trash, all or none.
 *
 * - `Trash` is the interface (tests put a folder in its place). The real one runs `/usr/bin/trash` (macOS 15+), which asks
 *   the system to move ONE item to the Trash of its own disk. It works on external disks, renames on a name clash, moves a
 *   symlink and never what it points at, and never falls back to deleting. Moving files into `~/.Trash` by hand does none
 *   of that, and macOS guards that folder. Without that command the functions say they are not available.
 * - Files are first gathered (renamed, so instant and without copying) in one folder, `.frameback/to-trash/<name>/`, with
 *   their paths inside and a `frameback-restore.json` that says what they are. That folder is what goes to the Trash. Any
 *   failure before that puts every file back.
 * - Before moving anything, what is about to happen is written next to that folder (`<name>.json`). Once the folder is in the
 *   Trash it becomes the record (`freed.json` and the project log) and goes away. If Frameback stops in between, or the record
 *   cannot be written, the note stays: it counts as the record, and is completed later (`putBackStaged`).
 * - Neither note lists the files: the folder has each one at its own path. So a note is small with any number of files.
 * - `putBackStaged` returns to its place whatever is found in `to-trash/`: what a crash left half way, and what the owner
 *   restored with the Finder's "Put Back". It never replaces a file.
 */
import { execFile } from "node:child_process";
import { promises as fsp, constants as FS } from "node:fs";
import path from "node:path";
import { FRAMEBACK_DIR, FREED_FILE, TO_TRASH_DIR as STAGING, MAX_OWN_BYTES, childEnv, readFreedFile, readOwn, type ArchivePart, type FreedFile } from "../core/index.js";
import { isRel, readState, updateState, type StateFile } from "./archive-store.js";
import { rmdirIfEmpty, walk } from "./walk.js";
import { FinalError, PROJECT_LOG, appendLog, fsyncDir, lstatOrNull, plainDir, withProjectLock, writeFileSynced } from "./finals.js";

export interface Trash {
  /** null: it can be used; else the reason, for the owner */
  unavailable(): Promise<string | null>;
  /** Moves this file or folder to the Trash. Throws if it could not. */
  move(abs: string): Promise<void>;
}

const TRASH_BIN = "/usr/bin/trash";
/** The way out when macOS refuses the background service. */
export const PERMISSION_HELP =
  "macOS did not let Frameback do it. On the Mac, open System Settings › Privacy & Security › Full Disk Access, turn it on for the program that runs Frameback (your terminal, or “node” when it runs in the background), restart Frameback and try again.";

export const isPermissionError = (e: unknown): boolean => {
  const err = e as NodeJS.ErrnoException & { stderr?: string };
  return err?.code === "EPERM" || err?.code === "EACCES" || /not permitted|permission/i.test(`${err?.stderr ?? ""} ${err?.message ?? ""}`);
};

export const systemTrash: Trash = {
  async unavailable() {
    if (process.platform !== "darwin") return "This needs the Mac's Trash: Frameback only frees space on a Mac.";
    return fsp.access(TRASH_BIN, FS.X_OK).then(() => null, () => "This needs macOS 15 or later (the system's “trash” command).");
  },
  move(abs) {
    return new Promise((resolve, reject) => {
      execFile(TRASH_BIN, ["-s", abs], { env: childEnv(), timeout: 120_000 }, (e, _out, stderr) => (e ? reject(Object.assign(e, { stderr })) : resolve()));
    });
  },
};

// ------------------------------------------------------------------- staging ----

const RESTORE_FILE = "frameback-restore.json";
/** Another Frameback of this computer may be at work on a recent one. */
const OTHER_PROCESS_MS = 3_600_000;

export interface StageItem {
  /** relative to the project */
  rel: string;
  ino: number;
  /** what the owner saw */
  size?: number;
  mtimeMs?: number;
}
export interface Staged {
  projectReal: string;
  name: string;
  abs: string;
  /** how many files */
  count: number;
}
export interface StageChecks {
  /** right before each one moves; throws to move nothing */
  before?(rel: string): Promise<void>;
  /** once they are all in the folder */
  verify?(stagedAbs: string): Promise<boolean>;
}
/** What will be written down once the files are in the Trash. */
export interface FreedRecord {
  by: FreedFile["by"];
  at: string;
  /** the files that get an entry in `freed.json` (their reviews say why the file is not there) */
  named: string[];
  /** the line of the project log; the name in the Trash is added */
  log: Record<string, unknown>;
  /** an archived project: what left, for the `released` list of the copy that holds it */
  released?: { copy: string; parts: ArchivePart[]; bytes: number };
}
/** It does not list the files: the folder itself says which they are and where each one goes, however many. */
interface FreedNote extends FreedRecord {
  pid: number;
}
const noteOf = (stagedAbs: string) => `${stagedAbs}.json`;

interface RestoreNote {
  howToRestore: string;
  at: string;
  pid: number;
}

/** Staging folders this process is working on. */
const active = new Set<string>();
const inProject = (projectReal: string, rel: string) => path.join(projectReal, ...rel.split("/"));
const changed = () => new FinalError(409, "plan_stale", "the files changed meanwhile: nothing was moved. Look at the list again");

/**
 * Gathers `items` in a folder called `name`. Call it under the project lock. Throws with everything back in its place when
 * an item is not the one seen, is reached through a symlink, or `checks` refuse.
 */
export async function stage(projectReal: string, name: string, items: StageItem[], record: FreedRecord, checks: StageChecks = {}): Promise<Staged> {
  const root = (await plainDir(projectReal, `${FRAMEBACK_DIR}/${STAGING}`, true))!;
  let abs = "";
  for (let n = 1; ; n++) {
    abs = path.join(root, n === 1 ? name : `${name} ${n}`);
    if (active.has(abs)) continue;
    active.add(abs); // before it exists: the sweep must not take it for something left behind
    try {
      await fsp.mkdir(abs);
      break;
    } catch (e) {
      active.delete(abs);
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || n > 99) throw e;
    }
  }
  const staged: Staged = { projectReal, name: path.basename(abs), abs, count: items.length };
  try {
    const note: RestoreNote = {
      howToRestore: "Frameback moved these files here to free space. To get one back, move it to the same path inside the project folder.",
      at: new Date().toISOString(),
      pid: process.pid,
    };
    await writeFileSynced(path.join(abs, RESTORE_FILE), JSON.stringify(note, null, 2) + "\n");
    await writeFileSynced(noteOf(abs), JSON.stringify({ ...record, pid: process.pid } satisfies FreedNote, null, 2) + "\n");
    for (const i of items) {
      const dir = path.posix.dirname(i.rel);
      if (dir !== "." && !(await plainDir(projectReal, dir, false))) throw changed();
      const st = await lstatOrNull(inProject(projectReal, i.rel));
      if (!st || st.ino !== i.ino || (i.size !== undefined && (st.size !== i.size || st.mtimeMs !== i.mtimeMs))) throw changed();
      await checks.before?.(i.rel);
      const to = inProject(abs, i.rel);
      await fsp.mkdir(path.dirname(to), { recursive: true });
      await fsp.rename(inProject(projectReal, i.rel), to);
    }
    await fsyncDir(abs);
    if (checks.verify && !(await checks.verify(abs))) throw changed();
    return staged;
  } catch (e) {
    const stuck = await putBack(staged);
    if (!stuck.length) throw e;
    throw new FinalError(500, "files_stuck", `The files were not moved to the Trash. ${whereStuck(staged, stuck)}`, { stuck: stuck.slice(0, 100) });
  }
}

/**
 * Sends the gathered folder to the Trash; when that fails, the files go back to their place and it throws, saying which did not.
 * `recorded`: false = they are in the Trash but that could not be written down yet (the note stays; see above).
 */
export async function discard(staged: Staged, trash: Trash): Promise<{ recorded: boolean }> {
  const record = () => withHeldLock(staged.projectReal, (fbDir) => complete(staged.projectReal, fbDir, staged.abs)).then(() => ({ recorded: true }), (e: unknown) => {
    process.stderr.write(`frameback: the files are in the Trash, but it could not be written down: ${(e as Error).message}\n`);
    return { recorded: false };
  });
  try {
    await trash.move(staged.abs);
    if (await lstatOrNull(staged.abs)) throw new Error("the files are still there");
    return await record();
  } catch (e) {
    const left = await lstatOrNull(staged.abs).catch(() => true);
    if (!left) return await record(); // it did move (the command failed after)
    // without the lock nothing is moved: they stay together in the staging folder and are put back later
    const stuck = await withHeldLock(staged.projectReal, () => putBack(staged)).catch(() => filesIn(staged.abs)).catch(() => ["?"]);
    const why = isPermissionError(e) ? PERMISSION_HELP : "The Trash did not take the files.";
    throw new FinalError(500, isPermissionError(e) ? "no_permission" : "trash_failed", `${why} ${stuck.length ? whereStuck(staged, stuck) : "Nothing was removed: every file is back in its place."}`, stuck.length ? { stuck: stuck.slice(0, 100) } : {});
  } finally {
    active.delete(staged.abs);
  }
}

const whereStuck = (s: Staged, stuck: string[]) =>
  `${stuck.length} of ${s.count} could not go back to their place and are NOT lost: they are in the project, in ${FRAMEBACK_DIR}/${STAGING}/${s.name}/ (a hidden folder). Frameback tries again each time the project is opened. Files: ${stuck.slice(0, 10).join(", ")}${stuck.length > 10 ? ` and ${stuck.length - 10} more` : ""}.`;

/** The files gathered in the folder, by their path in the project. What the Finder leaves there by itself does not count. */
async function filesIn(abs: string): Promise<string[]> {
  return (await walk(abs)).filter((w) => w.kind !== "dir" && !w.rel.startsWith(RESTORE_FILE) && !w.rel.startsWith(`.${RESTORE_FILE}`) && !/(^|\/)(\.DS_Store|\._[^/]*)$/.test(w.rel)).map((w) => w.rel);
}

/** Returns the files that are still in the staging folder (they could not go back, or another file took their place). */
async function putBack(s: Pick<Staged, "projectReal" | "abs">): Promise<string[]> {
  const stuck: string[] = [];
  const made = new Set<string>();
  try {
    for (const rel of await filesIn(s.abs)) {
      const from = inProject(s.abs, rel);
      const to = inProject(s.projectReal, rel);
      try {
        const dir = path.posix.dirname(rel);
        if (dir !== "." && !made.has(dir)) {
          await plainDir(s.projectReal, dir, true);
          made.add(dir);
        }
        if (await lstatOrNull(to)) stuck.push(rel); // never over another file
        else await fsp.rename(from, to);
      } catch {
        stuck.push(rel);
      }
    }
    if (!stuck.length) {
      await fsp.rm(noteOf(s.abs), { force: true }).catch(() => undefined); // nothing left: nothing to write down
      await fsp.rm(path.join(s.abs, RESTORE_FILE), { force: true }).catch(() => undefined);
      await removeEmptyDirs(s.abs);
    }
    return stuck;
  } finally {
    active.delete(s.abs);
  }
}

/**
 * The folder `abs` is in the Trash: turns its note into the record. Under the project lock. Everything is read again after
 * writing it, and it throws, with the note in place, when something is not there.
 */
async function complete(projectReal: string, fbDir: string, abs: string): Promise<void> {
  const note = await readNote(noteOf(abs));
  if (!note) throw new Error("its note cannot be read");
  const gone: string[] = [];
  for (const f of note.named) if (!(await lstatOrNull(inProject(projectReal, f)))) gone.push(f);
  // a project that was freed always left something; a cleanup whose files are all back did not happen
  if (note.released || gone.length || !note.named.length) {
    if (gone.length) {
      const target = path.join(fbDir, FREED_FILE);
      const st = await lstatOrNull(target);
      if (st && !st.isFile()) throw new FinalError(403, "outside_root", `${FREED_FILE} must be a regular file`);
      // damaged, too big or with another shape: never written over. What is not understood in it is kept as it is
      const was: unknown = st ? await readOwn(target).catch(() => null) : { schemaVersion: 1, files: {} };
      if (!isObject(was) || !isObject(was.files)) throw new Error(`${FRAMEBACK_DIR}/${FREED_FILE} cannot be read or is not a list of Frameback's, and it is left as it is`);
      const understood = await readFreedFile(projectReal);
      const files = { ...was.files };
      for (const f of gone) {
        const name = path.posix.basename(f);
        if (Object.hasOwn(files, name) && !understood.has(name)) throw new Error(`${FRAMEBACK_DIR}/${FREED_FILE} says something about ${name} that Frameback does not understand, and it is left as it is`);
        files[name] = { path: f, at: note.at, by: note.by };
      }
      const text = JSON.stringify({ ...was, files }, null, 2) + "\n";
      if (Buffer.byteLength(text) > MAX_OWN_BYTES) throw new Error(`${FREED_FILE} would be too big`);
      await writeFileSynced(target, text);
      const now = await readFreedFile(projectReal);
      if (gone.some((f) => now.get(path.posix.basename(f))?.at !== note.at)) throw new Error(`${FREED_FILE} was not written`);
    }
    if (note.released) {
      const { copy, parts, bytes } = note.released;
      const of = (s: StateFile) => s.copies.find((x) => x.id === copy);
      const has = (s: StateFile) => !of(s) || of(s)!.released.some((r) => r.at === note.at);
      await updateState(projectReal, (s) => void (has(s) || of(s)!.released.push({ at: note.at, parts, bytes })));
      if (!has(await readState(projectReal))) throw new Error("the state of the archive was not written");
    }
    const line = { ...note.log, trash: path.basename(abs) };
    const logged = async () => (await fsp.readFile(path.join(fbDir, PROJECT_LOG), "utf8").catch(() => "")).includes(`${JSON.stringify(line)}\n`);
    if (!(await logged())) await appendLog(fbDir, line); // a cut right before the note goes away does not write it twice
    if (!(await logged())) throw new Error("the project log was not written");
  }
  await fsp.rm(noteOf(abs), { force: true });
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

async function readNote(file: string): Promise<FreedNote | null> {
  const n = (await readOwn(file).catch(() => null)) as FreedNote | null;
  return n && Array.isArray(n.named) && n.named.every(isRel) && typeof n.at === "string" && (n.by === "cleanup" || n.by === "archive") ? n : null;
}

/** Removes `dir` and its folders if they hold nothing at all . */
async function removeEmptyDirs(dir: string): Promise<void> {
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) if (e.isDirectory()) await removeEmptyDirs(path.join(dir, e.name));
  await rmdirIfEmpty(dir);
}

const otherAtWork = (note: { pid: number; at: string }) => note.pid !== process.pid && alive(note.pid) && Date.now() - Date.parse(note.at) < OTHER_PROCESS_MS;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

const count = (n: number) => `${n} file${n === 1 ? "" : "s"}`;

/**
 * Puts back what a crash, or the Finder's "Put Back", left in `to-trash/`, and completes the record of what did reach the
 * Trash. Cheap when there is nothing. Returns what it could not do, for the owner: nothing stays hidden in silence.
 */
export async function putBackStaged(projectReal: string): Promise<string[]> {
  const told: string[] = [];
  const rootRel = `${FRAMEBACK_DIR}/${STAGING}`;
  const root = await plainDir(projectReal, rootRel, false).catch(() => null);
  if (!root) return told;
  for (const e of await fsp.readdir(root, { withFileTypes: true }).catch(() => [])) {
    const abs = path.join(root, e.name);
    if (!e.isDirectory() || active.has(abs)) continue;
    const where = `in the project, in ${rootRel}/${e.name}/ (a hidden folder)`;
    try {
      const note = (await readOwn(path.join(abs, RESTORE_FILE)).catch(() => null)) as RestoreNote | null;
      if (typeof note?.at !== "string" || typeof note.pid !== "number") {
        const files = await filesIn(abs);
        if (!files.length) { // a crash before anything was moved, or after everything was put back: nothing to write down
          await fsp.rm(noteOf(abs), { force: true });
          await removeEmptyDirs(abs);
        }
        if (files.length) told.push(`${count(files.length)} did not reach the Trash and Frameback cannot read its note about them, so it does not touch them. They are NOT lost: they are ${where}. Move each one to the same path inside the project folder.`);
        continue;
      }
      if (otherAtWork(note)) continue;
      const stuck = await withHeldLock(projectReal, async () => (active.has(abs) || !(await lstatOrNull(abs)) ? [] : putBack({ projectReal, abs })));
      if (stuck.length) told.push(`${count(stuck.length)} could not go back to ${stuck.length === 1 ? "its" : "their"} place: another file is there, or it cannot be written. NOT lost: ${where}. Files: ${stuck.slice(0, 5).join(", ")}${stuck.length > 5 ? "…" : ""}`);
    } catch (err) {
      told.push(`Files that did not reach the Trash could not go back to their place (${(err as NodeJS.ErrnoException).code ?? (err as Error).message}). They are NOT lost: they are ${where}. Frameback tries again when the project is opened.`);
    }
  }
  for (const name of await fsp.readdir(root).catch(() => [])) {
    const abs = path.join(root, name.slice(0, -".json".length));
    if (!name.endsWith(".json") || active.has(abs) || (await lstatOrNull(abs))) continue;
    const note = await readNote(noteOf(abs));
    if (note && otherAtWork(note)) continue;
    try {
      await withHeldLock(projectReal, async (fbDir) => {
        if (await lstatOrNull(noteOf(abs))) await complete(projectReal, fbDir, abs);
      });
    } catch (err) {
      told.push(`Frameback sent the folder “${path.basename(abs)}” to the Trash and could not write it down in the project (${(err as NodeJS.ErrnoException).code ?? (err as Error).message}). The files are in that folder of the Trash. Its note is ${rootRel}/${name}.`);
    }
  }
  return told;
}

/** The project lock for work that may take longer than the time after which another process takes a lock for abandoned: keeps it fresh. */
export function withHeldLock<T>(projectReal: string, fn: (fbDir: string) => Promise<T>): Promise<T> {
  return withProjectLock(projectReal, async (fbDir) => {
    const t = setInterval(() => void fsp.utimes(path.join(fbDir, ".lock"), new Date(), new Date()).catch(() => undefined), 1000);
    try {
      return await fn(fbDir);
    } finally {
      clearInterval(t);
    }
  });
}

/** After freeing: the folders these files left empty go away, up to `top` (which stays). */
export async function removeEmptied(projectReal: string, files: string[], tops: string[]): Promise<void> {
  const dirs = new Set<string>();
  for (const f of files) {
    const top = tops.find((t) => f.toLowerCase().startsWith(`${t.toLowerCase()}/`));
    if (!top) continue;
    const depth = top.split("/").length;
    for (let d = path.posix.dirname(f); d.split("/").length > depth; d = path.posix.dirname(d)) dirs.add(d);
  }
  for (const d of [...dirs].sort((a, b) => b.split("/").length - a.split("/").length)) {
    const abs = await plainDir(projectReal, d, false).catch(() => null);
    if (abs) await rmdirIfEmpty(abs);
  }
}
