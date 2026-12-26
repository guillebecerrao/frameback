/**
 * Adopt the project template — APPLY, RESUME and UNDO (EP-006 N11, SPEC §8.3, BL-053). The plan is `planAdopt`
 * (adopt.ts); this module executes it with a durable log so a crash at any point can be resumed or undone.
 *
 * Safety design (the ops are the plan's: mkdir, move, write-manifest, rewrite-review — nothing else ever happens):
 *  - Apply only the plan that was reviewed: the plan is recomputed (read-only) and its `planHash` must match, before
 *    and again under the project lock (`plan_stale` otherwise). A `partial` plan (conflicts) is refused unless
 *    `onlyClean` (the conflicted bases are already out of the ops); `blocked` / `already_adopted` are refused.
 *  - Refused while something may be writing: the project lock (`.frameback/.lock`, the store's mkdir lock) is held,
 *    a moved review has a `.lock`, an agent cursor in `.cursors/` has a live heartbeat (BL-077), or any file of a
 *    moved review was written in the last `quietMs` (default 120 s; a running server / agent may be mid-round).
 *    An unfinished adopt log (crashed or stopped) refuses a new apply: resume it or undo it first.
 *  - Every op is preflighted against the disk before the first write (sources with the same identity, targets
 *    absent, target parents created in order, same volume), then journaled: an append-only, fsync'ed
 *    `.frameback/adopt/<id>.journal.ndjson` gets `begin` before and `done` after each op. The header
 *    `.frameback/adopt/<id>.json` (written atomically before the first op) holds every op, its inverse, the identity
 *    (dev, ino, size, mtime) of each source and the mtimes of every directory the apply touches.
 *  - Never overwrites: files move with `link` + `unlink` (link fails if the target exists); directories with `rename`
 *    after an `lstat` check, while holding the review's own lock (a store writer waits, then fails on the old path
 *    instead of writing half a review). `EXDEV` (another volume) stops: nothing is ever copied. The manifest is
 *    linked into place from a fsync'ed temp file; a `review.json` rewrite keeps the original inode as `.bak`.
 *  - Undo walks the ops in reverse and checks each one before reverting it (moved file still the same inode,
 *    manifest / review.json unchanged since apply, created folder empty); it stops at the first conflict and says
 *    which. Then it restores the recorded directory mtimes, so the tree is identical (paths, sizes, mtimes, bytes)
 *    except for `.frameback/adopt/` (the log is kept as the audit trail).
 *  - Resume and undo work from any crash point: each op's state is read back from the disk (pending / applied /
 *    half-done), never assumed from the journal alone.
 *
 * Paths in the log are project-relative, `/`-separated; nothing absolute is written into it.
 */
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { planAdopt, type AdoptOpX, type AdoptPlanX } from "./adopt.js";
import { FRAMEBACK_DIR, safeResolve } from "./project.js";
import { CURSOR_DIR, WATCH_TTL_MS } from "./presence.js";
import { REVIEW_FILE } from "./store.js";

export const ADOPT_LOG_KIND = "frameback.adopt-log";
export const ADOPT_LOG_VERSION = 1;
export const ADOPT_LOG_DIR = `${FRAMEBACK_DIR}/adopt`;
/** files of a moved review written more recently than this refuse the apply (someone may be mid-round) */
export const ADOPT_QUIET_MS = 120_000;
const LOCK_DIR = ".lock";
const LOCK_BY = "frameback-adopt";
const ID_RE = /^\d{8}T\d{6}(?:\d{3})?Z-[0-9a-f]{6}$/;

export type AdoptErrorCode =
  | "plan_stale"
  | "conflicts"
  | "blocked"
  | "already_adopted"
  | "locked"
  | "busy"
  | "unfinished"
  | "no_hash"
  | "invalid_log"
  | "nothing_to_do"
  | "preflight"
  | "stopped";

export class AdoptError extends Error {
  constructor(
    public code: AdoptErrorCode,
    message: string,
    public details: string[] = [],
    /** project-relative log path, when a log exists for this error (stopped / unfinished) */
    public log?: string,
  ) {
    super(message);
  }
}

/** identity of a source at apply time; a move is only done / undone on the same inode */
export interface SrcId {
  kind: "file" | "dir";
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

export interface LogOp {
  i: number;
  op: AdoptOpX["op"];
  from?: string;
  to: string;
  why: string;
  group: string;
  role: AdoptOpX["role"];
  /** human-readable inverse */
  inverse: string;
  /** move: the source as it was */
  src?: SrcId;
  /** move of a review dir: taken with its lock */
  review?: boolean;
  /** write-manifest: exact bytes and their sha1 */
  text?: string;
  sha1?: string;
  /** rewrite-review */
  rewrite?: { backup: string; edits: { field: string; from: string; to: string }[]; origSha1: string; origIno: number; newText: string; newSha1: string };
}

export interface LogHeader {
  kind: typeof ADOPT_LOG_KIND;
  version: typeof ADOPT_LOG_VERSION;
  id: string;
  createdAt: string;
  pid: number;
  planHash: string;
  onlyClean: boolean;
  includeFinalNamed: boolean;
  /** `.frameback/` did not exist before this apply */
  createdFrameDir: boolean;
  ops: LogOp[];
  /** directories whose mtime the apply changes, as they were (restored by undo) */
  dirs: { path: string; ino: number; atimeMs: number; mtimeMs: number }[];
  plan: { status: AdoptPlanX["status"]; summary: AdoptPlanX["summary"]; conflicts: AdoptPlanX["conflicts"]; untouched: number; warnings: number };
}

export type JournalEv =
  | { ev: "begin" | "done"; i: number }
  | { ev: "undo-begin" | "undo-done"; i: number }
  | { ev: "complete" | "undone" | "resume" | "undo" }
  | { ev: "stopped" | "undo-stopped"; i: number; reason: string };

export type AdoptLogState = "applying" | "stopped" | "complete" | "undoing" | "undo-stopped" | "undone";

export interface AdoptResult {
  /** project-relative path of the log header (`.frameback/adopt/<id>.json`) */
  log: string;
  id: string;
  applied: number;
  ops: number;
  state: AdoptLogState;
  notes: string[];
}

/** test seam: called around each op; throwing (or killing the process) simulates a crash at that point */
export type CrashHook = (phase: "apply" | "undo", i: number, point: "before" | "mid" | "after") => void;

export interface AdoptApplyOptions {
  planHash: string;
  /** with conflicts (`partial`), apply only the clean bases */
  onlyClean?: boolean;
  /** the plan was made with includeFinalNamed */
  includeFinalNamed?: boolean;
  quietMs?: number;
  now?: () => number;
  crash?: CrashHook;
}

export interface AdoptRunOptions {
  quietMs?: number;
  now?: () => number;
  crash?: CrashHook;
}

// ------------------------------------------------------------------ helpers ----

const abs = (root: string, rel: string) => (rel ? path.join(root, ...rel.split("/")) : root);
const sha1 = (b: string | Buffer) => createHash("sha1").update(b).digest("hex");
const errCode = (e: unknown) => (e as NodeJS.ErrnoException)?.code;

async function lst(p: string): Promise<fs.Stats | null> {
  try {
    return await fsp.lstat(p);
  } catch (e) {
    if (errCode(e) === "ENOENT" || errCode(e) === "ENOTDIR") return null;
    throw e;
  }
}

function idOf(st: fs.Stats): SrcId {
  return { kind: st.isDirectory() ? "dir" : "file", dev: st.dev, ino: st.ino, size: st.isDirectory() ? 0 : st.size, mtimeMs: st.isDirectory() ? 0 : st.mtimeMs };
}
const sameInode = (st: fs.Stats | null, id: SrcId) => !!st && st.dev === id.dev && st.ino === id.ino && (id.kind === "dir" ? st.isDirectory() : st.isFile());
const sameFile = (st: fs.Stats | null, id: SrcId) => sameInode(st, id) && (id.kind === "dir" || (st!.size === id.size && st!.mtimeMs === id.mtimeMs));

async function fsyncDir(dir: string): Promise<void> {
  let h: fsp.FileHandle | undefined;
  try {
    h = await fsp.open(dir, "r");
    await h.sync();
  } catch {
    /* some filesystems cannot fsync a directory */
  } finally {
    await h?.close();
  }
}

async function writeDurable(file: string, data: string, flag: "wx" | "w" = "wx"): Promise<void> {
  const h = await fsp.open(file, flag);
  try {
    await h.writeFile(data);
    await h.sync();
  } finally {
    await h.close();
  }
}

async function readHash(file: string): Promise<{ sha1: string; ino: number } | null> {
  try {
    const [buf, st] = await Promise.all([fsp.readFile(file), fsp.lstat(file)]);
    return { sha1: sha1(buf), ino: st.ino };
  } catch (e) {
    if (errCode(e) === "ENOENT") return null;
    throw e;
  }
}

function newId(now: number): string {
  return `${new Date(now).toISOString().replace(/[-:.]/g, "")}-${randomBytes(3).toString("hex")}`;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return errCode(e) === "EPERM";
  }
}

/** set a field of a parsed review.json (`timeline.sourceFile`); returns false when the current value is not `from` */
function setField(obj: Record<string, unknown>, field: string, from: string, to: string): boolean {
  const keys = field.split(".");
  let cur: Record<string, unknown> = obj;
  for (const k of keys.slice(0, -1)) {
    const next = cur[k];
    if (!next || typeof next !== "object") return false;
    cur = next as Record<string, unknown>;
  }
  const last = keys.at(-1)!;
  if (cur[last] !== from) return false;
  cur[last] = to;
  return true;
}

// ------------------------------------------------------------------- locks ----

interface LockOwner {
  pid: number;
  at: string;
  by?: string;
  log?: string;
}

/**
 * The project lock (`.frameback/.lock`), the same mkdir lock the store uses. Never waits: held by a live process →
 * `locked`. A lock whose owner process is dead is stolen. Kept fresh while held (the store steals locks older than 10 s).
 */
async function acquireProjectLock(root: string, log: string): Promise<() => Promise<void>> {
  const dir = abs(root, `${FRAMEBACK_DIR}/${LOCK_DIR}`);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fsp.mkdir(dir);
      await fsp.writeFile(path.join(dir, "owner"), JSON.stringify({ pid: process.pid, at: new Date().toISOString(), by: LOCK_BY, log } satisfies LockOwner));
      const timer = setInterval(() => {
        const t = new Date();
        fsp.utimes(dir, t, t).catch(() => undefined);
      }, 2_000);
      timer.unref();
      return async () => {
        clearInterval(timer);
        await fsp.rm(dir, { recursive: true, force: true });
      };
    } catch (e) {
      if (errCode(e) !== "EEXIST") throw e;
      const owner = await readOwner(dir);
      if (owner && owner.pid !== process.pid && !pidAlive(owner.pid)) {
        await fsp.rm(dir, { recursive: true, force: true });
        continue;
      }
      throw new AdoptError("locked", "the project is locked by another Frameback process (approving a final, another adopt…); try again when it is done", [
        owner ? `${FRAMEBACK_DIR}/${LOCK_DIR} held by pid ${owner.pid} since ${owner.at}` : `${FRAMEBACK_DIR}/${LOCK_DIR} exists`,
      ]);
    }
  }
  throw new AdoptError("locked", "could not take the project lock");
}

async function readOwner(lockDir: string): Promise<LockOwner | null> {
  try {
    const o = JSON.parse(await fsp.readFile(path.join(lockDir, "owner"), "utf8")) as LockOwner;
    return typeof o?.pid === "number" ? o : null;
  } catch {
    return null;
  }
}

/** lock a review dir for the duration of its move (its `.lock` travels with it and is removed at the target) */
async function lockReview(dirAbs: string, log: string): Promise<void> {
  try {
    await fsp.mkdir(path.join(dirAbs, LOCK_DIR));
  } catch (e) {
    if (errCode(e) === "EEXIST") throw new AdoptError("busy", "a Frameback process is writing to this review right now");
    throw e;
  }
  await fsp.writeFile(path.join(dirAbs, LOCK_DIR, "owner"), JSON.stringify({ pid: process.pid, at: new Date().toISOString(), by: LOCK_BY, log } satisfies LockOwner));
}

/** remove a review `.lock` only when it is ours (this log) */
async function unlockReview(dirAbs: string, log: string): Promise<boolean> {
  const lock = path.join(dirAbs, LOCK_DIR);
  const owner = await readOwner(lock);
  if (!owner || owner.by !== LOCK_BY || owner.log !== log) return false;
  await fsp.rm(lock, { recursive: true, force: true });
  return true;
}

// ---------------------------------------------------------------- journal ----

class Journal {
  constructor(private file: string) {}
  async append(e: JournalEv): Promise<void> {
    const h = await fsp.open(this.file, "a");
    try {
      await h.write(`${JSON.stringify({ at: new Date().toISOString(), ...e })}\n`);
      await h.sync();
    } finally {
      await h.close();
    }
  }
}

async function readJournal(file: string): Promise<(JournalEv & { at?: string })[]> {
  let text: string;
  try {
    text = await fsp.readFile(file, "utf8");
  } catch (e) {
    if (errCode(e) === "ENOENT") return [];
    throw e;
  }
  const out: (JournalEv & { at?: string })[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* a torn last line (crash while appending) carries no decision: the disk is read back anyway */
    }
  }
  return out;
}

function stateOf(j: JournalEv[]): AdoptLogState {
  let s: AdoptLogState = "applying";
  for (const e of j) {
    if (e.ev === "complete") s = "complete";
    else if (e.ev === "stopped") s = "stopped";
    else if (e.ev === "undo" || e.ev === "undo-begin") s = "undoing";
    else if (e.ev === "undo-stopped") s = "undo-stopped";
    else if (e.ev === "undone") s = "undone";
    else if (e.ev === "resume" || e.ev === "begin") s = s === "complete" ? s : "applying";
  }
  return s;
}

const headerRel = (id: string) => `${ADOPT_LOG_DIR}/${id}.json`;
const journalRel = (id: string) => `${ADOPT_LOG_DIR}/${id}.journal.ndjson`;

export interface AdoptLogInfo {
  id: string;
  log: string;
  createdAt: string;
  state: AdoptLogState;
  ops: number;
}

/** The adopt logs of a project, oldest first, with the state read from each journal. */
export async function listAdoptLogs(dir: string): Promise<AdoptLogInfo[]> {
  const root = await fsp.realpath(path.resolve(dir));
  let names: string[] = [];
  try {
    names = await fsp.readdir(abs(root, ADOPT_LOG_DIR));
  } catch {
    return [];
  }
  const out: AdoptLogInfo[] = [];
  for (const n of names.sort()) {
    const m = /^(.+)\.json$/.exec(n);
    if (!m || !ID_RE.test(m[1])) continue;
    try {
      const h = await readHeader(root, m[1]);
      out.push({ id: h.id, log: headerRel(h.id), createdAt: h.createdAt, state: stateOf(await readJournal(abs(root, journalRel(h.id)))), ops: h.ops.length });
    } catch {
      /* unreadable header: not ours to judge */
    }
  }
  return out;
}

/** `<id>`, `.frameback/adopt/<id>.json` (relative to the project) or an absolute path to it → the id. */
export function logIdOf(log: string): string {
  const base = path.basename(log).replace(/\.journal\.ndjson$/, "").replace(/\.json$/, "");
  if (!ID_RE.test(base)) throw new AdoptError("invalid_log", `not an adopt log: ${path.basename(log)}`);
  return base;
}

/** The project directory of an absolute log path (`<project>/.frameback/adopt/<id>.json`). */
export function projectOfLog(logPath: string): string {
  const d = path.dirname(path.resolve(logPath));
  if (path.basename(d) !== "adopt" || path.basename(path.dirname(d)) !== FRAMEBACK_DIR) throw new AdoptError("invalid_log", "the log must live in <project>/.frameback/adopt/");
  return path.dirname(path.dirname(d));
}

async function readHeader(root: string, id: string): Promise<LogHeader> {
  let h: LogHeader;
  try {
    h = JSON.parse(await fsp.readFile(abs(root, headerRel(id)), "utf8")) as LogHeader;
  } catch (e) {
    throw new AdoptError("invalid_log", errCode(e) === "ENOENT" ? `no adopt log ${id} in this project` : `the adopt log ${id} cannot be read`);
  }
  if (h?.kind !== ADOPT_LOG_KIND || h.version !== ADOPT_LOG_VERSION || h.id !== id || !Array.isArray(h.ops)) throw new AdoptError("invalid_log", `${headerRel(id)} is not a valid adopt log`);
  for (const o of h.ops) for (const rel of [o.from, o.to, o.rewrite?.backup].filter(Boolean) as string[]) {
    if (rel.startsWith("/") || rel.split("/").includes("..") || rel.includes("\\") || rel.includes("\0")) throw new AdoptError("invalid_log", `${headerRel(id)} holds an unsafe path`);
  }
  return h;
}

// ------------------------------------------------------------ busy checks ----

/** Reasons a moved review may be in use right now (empty = quiet). `dirRel` is where the review is now. */
async function reviewBusy(root: string, dirRel: string, now: number, quietMs: number): Promise<string[]> {
  const dir = abs(root, dirRel);
  const out: string[] = [];
  if (await lst(path.join(dir, LOCK_DIR))) out.push(`${dirRel}: has a .lock (a Frameback process is writing to it)`);
  // agent cursors (BL-077): a live heartbeat means a `watch` or the MCP long-poll is following this review
  let cursors: string[] = [];
  try {
    cursors = (await fsp.readdir(path.join(dir, CURSOR_DIR))).filter((n) => n.endsWith(".json"));
  } catch {
    /* none */
  }
  for (const n of cursors) {
    const f = path.join(dir, CURSOR_DIR, n);
    try {
      const st = await fsp.stat(f);
      const c = JSON.parse(await fsp.readFile(f, "utf8")) as { heartbeatAt?: string; ttlMs?: number; stoppedAt?: string | null };
      if (c.heartbeatAt && !c.stoppedAt) {
        const age = now - Date.parse(c.heartbeatAt);
        if (age < (c.ttlMs ?? WATCH_TTL_MS)) out.push(`${dirRel}: agent cursor ${n} has a live heartbeat (${Math.max(0, Math.round(age / 1000))} s ago); stop the watcher first`);
      } else if (!c.heartbeatAt && now - st.mtimeMs < quietMs) out.push(`${dirRel}: agent cursor ${n} was written ${Math.round((now - st.mtimeMs) / 1000)} s ago`);
    } catch {
      /* unreadable cursor: the recent-write check below still sees it */
    }
  }
  // any recent write inside the review (comments, events, review.json, snapshots, cursors)
  const stack = [dir];
  let newest = 0;
  let newestRel = "";
  while (stack.length) {
    const d = stack.pop()!;
    let names: string[] = [];
    try {
      names = await fsp.readdir(d);
    } catch {
      continue;
    }
    for (const n of names) {
      const p = path.join(d, n);
      const st = await lst(p);
      if (!st) continue;
      if (st.isDirectory()) stack.push(p);
      else if (st.mtimeMs > newest) {
        newest = st.mtimeMs;
        newestRel = path.relative(root, p).split(path.sep).join("/");
      }
    }
  }
  if (quietMs > 0 && newest && now - newest < quietMs)
    out.push(`${dirRel}: ${newestRel} was written ${Math.max(0, Math.round((now - newest) / 1000))} s ago; a server or agent may be mid-round (wait ${Math.round(quietMs / 1000)} s of quiet, or pass a shorter quiet window)`);
  return out;
}

async function unfinishedLogs(root: string): Promise<AdoptLogInfo[]> {
  return (await listAdoptLogs(root)).filter((l) => l.state !== "complete" && l.state !== "undone");
}

// ---------------------------------------------------------------- the ops ----

type OpState = "pending" | "applied" | "half" | "conflict";

/** Read an op's state back from the disk (never trusts the journal alone). `why` explains a conflict. */
async function opState(root: string, o: LogOp): Promise<{ state: OpState; why?: string }> {
  if (o.op === "mkdir") {
    const st = await lst(abs(root, o.to));
    if (!st) return { state: "pending" };
    return st.isDirectory() ? { state: "applied" } : { state: "conflict", why: `${o.to} exists and is not a folder` };
  }
  if (o.op === "move") {
    const src = o.src!;
    const [f, t] = await Promise.all([lst(abs(root, o.from!)), lst(abs(root, o.to))]);
    if (f && !t) return sameInode(f, src) ? { state: "pending" } : { state: "conflict", why: `${o.from} is not the file the plan recorded` };
    if (!f && t) return sameInode(t, src) ? { state: "applied" } : { state: "conflict", why: `${o.to} is not the file that was moved` };
    if (f && t) {
      if (src.kind === "file" && sameInode(f, src) && sameInode(t, src)) return { state: "half" }; // linked, not yet unlinked
      return { state: "conflict", why: `both ${o.from} and ${o.to} exist` };
    }
    return { state: "conflict", why: `neither ${o.from} nor ${o.to} exists` };
  }
  if (o.op === "write-manifest") {
    const h = await readHash(abs(root, o.to));
    if (!h) return { state: "pending" };
    return h.sha1 === o.sha1 ? { state: "applied" } : { state: "conflict", why: `${o.to} exists with other content (changed after adopt?)` };
  }
  // rewrite-review (the review dir has already moved: review.json is at `to`)
  const rw = o.rewrite!;
  const [cur, bak] = await Promise.all([readHash(abs(root, o.to)), readHash(abs(root, rw.backup))]);
  if (!cur) {
    // the review dir is not (or no longer) at its target: pending when review.json is back, untouched, at its origin
    const orig = o.from ? await readHash(abs(root, o.from)) : null;
    if (!bak && orig && orig.sha1 === rw.origSha1 && orig.ino === rw.origIno) return { state: "pending" };
    return { state: "conflict", why: `${o.to} is missing` };
  }
  if (!bak) return cur.sha1 === rw.origSha1 ? { state: "pending" } : { state: "conflict", why: `${o.to} changed since the plan` };
  if (bak.ino === rw.origIno && bak.sha1 === rw.origSha1) {
    if (cur.ino === bak.ino) return { state: "half" }; // backup linked, new content not yet in place
    if (cur.sha1 === rw.newSha1) return { state: "applied" };
    return { state: "conflict", why: `${o.to} changed after adopt rewrote it (new comments or a state change?)` };
  }
  return { state: "conflict", why: `${rw.backup} exists and is not the adopt backup` };
}

/** move a file without ever overwriting: link (fails if the target exists) then unlink */
async function moveFile(fromAbs: string, toAbs: string): Promise<void> {
  try {
    await fsp.link(fromAbs, toAbs);
  } catch (e) {
    const c = errCode(e);
    if (c === "EEXIST") throw new AdoptError("stopped", "the target appeared meanwhile; adopt never overwrites");
    if (c === "EXDEV") throw new AdoptError("stopped", "the target is on another volume; adopt never copies");
    if (c !== "EPERM" && c !== "ENOTSUP" && c !== "EOPNOTSUPP" && c !== "EMLINK") throw e;
    // a filesystem without hard links: check-then-rename (the window is the two syscalls, under the project lock)
    if (await lst(toAbs)) throw new AdoptError("stopped", "the target appeared meanwhile; adopt never overwrites");
    await renameNoCopy(fromAbs, toAbs);
    return;
  }
  await fsp.unlink(fromAbs);
}

async function renameNoCopy(fromAbs: string, toAbs: string): Promise<void> {
  try {
    await fsp.rename(fromAbs, toAbs);
  } catch (e) {
    if (errCode(e) === "EXDEV") throw new AdoptError("stopped", "the target is on another volume; adopt never copies");
    if (errCode(e) === "ENOTEMPTY" || errCode(e) === "EEXIST") throw new AdoptError("stopped", "the target appeared meanwhile; adopt never overwrites");
    throw e;
  }
}

async function moveDir(fromAbs: string, toAbs: string, isReview: boolean, logId: string): Promise<void> {
  if (isReview) await lockReview(fromAbs, logId);
  try {
    if (await lst(toAbs)) throw new AdoptError("stopped", "the target appeared meanwhile; adopt never overwrites");
    await renameNoCopy(fromAbs, toAbs);
  } catch (e) {
    if (isReview) await unlockReview(fromAbs, logId);
    throw e;
  }
  if (isReview) await unlockReview(toAbs, logId);
}

/** put `newText` in place of `file`, keeping the original inode as `backup` (link; never overwrites the backup) */
async function rewriteWithBackup(file: string, backup: string, newText: string, logId: string, linkDone: boolean): Promise<void> {
  const tmp = `${file}.${logId}.adopt-tmp`;
  await fsp.rm(tmp, { force: true });
  await writeDurable(tmp, newText);
  if (!linkDone) {
    try {
      await fsp.link(file, backup);
    } catch (e) {
      await fsp.rm(tmp, { force: true });
      if (errCode(e) === "EEXIST") throw new AdoptError("stopped", `${path.basename(backup)} exists; adopt never overwrites`);
      throw e;
    }
  }
  await fsp.rename(tmp, file);
}

async function applyOp(root: string, o: LogOp, logId: string, half: boolean): Promise<void> {
  if (o.op === "mkdir") {
    await fsp.mkdir(abs(root, o.to));
    return;
  }
  if (o.op === "move") {
    const fromAbs = abs(root, o.from!);
    const toAbs = abs(root, o.to);
    if (half) return void (await fsp.unlink(fromAbs)); // linked before the crash: finish it
    const st = await lst(fromAbs);
    if (!sameFile(st, o.src!)) throw new AdoptError("stopped", `${o.from} changed since the plan (size, mtime or identity)`);
    // re-validate the real parent of the target before writing (TOCTOU: a symlink swapped in)
    const parent = await safeResolve(root, path.posix.dirname(o.to));
    if (!parent.ok) throw new AdoptError("stopped", `the target folder of ${o.to} is not safe (${parent.code})`);
    const pst = await fsp.stat(parent.abs);
    if (pst.dev !== o.src!.dev) throw new AdoptError("stopped", `${o.to} would land on another volume; adopt never copies`);
    if (o.src!.kind === "file") await moveFile(fromAbs, toAbs);
    else await moveDir(fromAbs, toAbs, !!o.review, logId);
    return;
  }
  if (o.op === "write-manifest") {
    const tmp = abs(root, `${ADOPT_LOG_DIR}/${logId}.manifest.tmp`);
    await fsp.rm(tmp, { force: true });
    await writeDurable(tmp, o.text!);
    try {
      await fsp.link(tmp, abs(root, o.to));
    } catch (e) {
      const c = errCode(e);
      if (c === "EEXIST") throw new AdoptError("stopped", `${o.to} appeared meanwhile; adopt never overwrites`);
      if (c !== "EPERM" && c !== "ENOTSUP" && c !== "EOPNOTSUPP") throw e;
      await writeDurable(abs(root, o.to), o.text!, "wx");
    } finally {
      await fsp.rm(tmp, { force: true });
    }
    return;
  }
  const rw = o.rewrite!;
  await rewriteWithBackup(abs(root, o.to), abs(root, rw.backup), rw.newText, logId, half);
}

/** Revert one op (its state was read back as applied or half). */
async function revertOp(root: string, o: LogOp, logId: string, state: OpState): Promise<void> {
  if (o.op === "mkdir") {
    const d = abs(root, o.to);
    let names = await fsp.readdir(d);
    // Finder drops .DS_Store into any folder it shows; that metadata file is the only thing undo removes
    if (names.length && names.every((n) => n === ".DS_Store")) {
      await fsp.unlink(path.join(d, ".DS_Store"));
      names = [];
    }
    if (names.length) throw new AdoptError("stopped", `${o.to}/ is not empty (${names.slice(0, 3).join(", ")}${names.length > 3 ? "…" : ""}): something was added after adopt; move it out and run undo again`);
    await fsp.rmdir(d);
    return;
  }
  if (o.op === "move") {
    const fromAbs = abs(root, o.from!);
    const toAbs = abs(root, o.to);
    if (state === "half") return void (await fsp.unlink(toAbs)); // both names, same inode: drop the new one
    if (o.src!.kind === "file") await moveFile(toAbs, fromAbs);
    else await moveDir(toAbs, fromAbs, !!o.review, logId);
    return;
  }
  if (o.op === "write-manifest") {
    await fsp.unlink(abs(root, o.to));
    return;
  }
  const rw = o.rewrite!;
  const file = abs(root, o.to);
  const backup = abs(root, rw.backup);
  if (state === "half") return void (await fsp.unlink(backup)); // review.json is still the original inode
  await fsp.rename(backup, file); // review.json verified to be exactly what adopt wrote
}

async function cleanupTemps(root: string, h: LogHeader): Promise<void> {
  await fsp.rm(abs(root, `${ADOPT_LOG_DIR}/${h.id}.manifest.tmp`), { force: true });
  for (const o of h.ops) {
    if (o.op === "rewrite-review") await fsp.rm(`${abs(root, o.to)}.${h.id}.adopt-tmp`, { force: true });
    if (o.op === "move" && o.review) for (const p of [o.from!, o.to]) if (await lst(abs(root, p))) await unlockReview(abs(root, p), h.id);
  }
}

// ------------------------------------------------------------------ apply ----

/**
 * Apply the plan whose hash is `planHash`. Throws `AdoptError` (nothing written) when the plan is stale, conflicted,
 * locked, busy or blocked by an unfinished log; once the first op ran, an error leaves a resumable / undoable log
 * (`code: "stopped"`, `log` set).
 */
export async function applyAdopt(dirArg: string, opts: AdoptApplyOptions): Promise<AdoptResult> {
  const now = opts.now ?? Date.now;
  const quietMs = opts.quietMs ?? ADOPT_QUIET_MS;
  if (!opts.planHash || !/^[0-9a-f]{64}$/.test(opts.planHash)) throw new AdoptError("no_hash", "pass the planHash printed by `frameback adopt <dir>` (apply only runs the plan you reviewed)");
  const root = await fsp.realpath(path.resolve(dirArg)).catch(() => {
    throw new Error(`not a directory: ${dirArg}`);
  });

  // 1. read-only checks
  const check = async () => {
    const unf = await unfinishedLogs(root);
    if (unf.length)
      throw new AdoptError("unfinished", `an earlier adopt did not finish (${unf[0].state}); resume it or undo it first`, unf.map((l) => `${l.log}: ${l.state}`), unf[0].log);
    const plan = await planAdopt(root, { includeFinalNamed: opts.includeFinalNamed });
    if (plan.planHash !== opts.planHash) throw new AdoptError("plan_stale", "the project changed since this plan was made; run `frameback adopt <dir>` again and review the new plan", [`current planHash: ${plan.planHash}`]);
    if (plan.status === "already_adopted") throw new AdoptError("already_adopted", "the project already has a valid manifest: nothing to adopt");
    if (plan.status === "blocked") throw new AdoptError("blocked", "the plan is blocked (see its conflicts)", plan.conflicts.map((c) => `[${c.code}] ${c.path}: ${c.reason}`));
    if (plan.status === "partial" && !opts.onlyClean)
      throw new AdoptError("conflicts", `the plan has ${plan.conflicts.length} conflict(s); fix them and re-plan, or apply only the clean bases explicitly (--only-clean)`, plan.conflicts.map((c) => `[${c.code}] ${c.path}: ${c.reason}`));
    const busy: string[] = [];
    for (const o of plan.ops) if (o.op === "move" && o.role === "review") busy.push(...(await reviewBusy(root, o.from!, now(), quietMs)));
    if (busy.length) throw new AdoptError("busy", "a review that would move may be in use right now", busy);
    return plan;
  };
  await check();
  const projLock = abs(root, `${FRAMEBACK_DIR}/${LOCK_DIR}`);
  const lockOwner = await readOwner(projLock);
  if ((await lst(projLock)) && !(lockOwner && lockOwner.pid !== process.pid && !pidAlive(lockOwner.pid)))
    throw new AdoptError("locked", "the project is locked by another Frameback process; try again when it is done", [lockOwner ? `held by pid ${lockOwner.pid} since ${lockOwner.at}` : `${FRAMEBACK_DIR}/${LOCK_DIR} exists`]);

  // 2. lock, re-check under the lock
  const rootPre = await fsp.lstat(root);
  const createdFrameDir = !(await lst(abs(root, FRAMEBACK_DIR)));
  const adoptDirPre = await lst(abs(root, ADOPT_LOG_DIR));
  const id = newId(now());
  await fsp.mkdir(abs(root, ADOPT_LOG_DIR), { recursive: true });
  const release = await acquireProjectLock(root, id);
  let headerWritten = false;
  try {
    const plan = await check();
    const ops = await preflight(root, plan);
    if (!ops.some((o) => o.op !== "mkdir")) throw new AdoptError("nothing_to_do", "the plan has nothing to apply");
    const dirs = await touchedDirs(root, ops);
    // the root as it was before `.frameback/` was created for the log
    const r0 = dirs.find((d) => d.path === "");
    if (r0) Object.assign(r0, { atimeMs: rootPre.atimeMs, mtimeMs: rootPre.mtimeMs });
    const header: LogHeader = {
      kind: ADOPT_LOG_KIND,
      version: ADOPT_LOG_VERSION,
      id,
      createdAt: new Date(now()).toISOString(),
      pid: process.pid,
      planHash: plan.planHash,
      onlyClean: !!opts.onlyClean,
      includeFinalNamed: !!opts.includeFinalNamed,
      createdFrameDir,
      ops,
      dirs,
      plan: { status: plan.status, summary: plan.summary, conflicts: plan.conflicts, untouched: plan.untouched.length, warnings: plan.warnings.length },
    };
    // 3. durable header, then the journaled ops
    const tmp = abs(root, `${ADOPT_LOG_DIR}/.${id}.json.tmp`);
    await writeDurable(tmp, `${JSON.stringify(header, null, 2)}\n`);
    await fsp.link(tmp, abs(root, headerRel(id)));
    await fsp.unlink(tmp);
    await fsyncDir(abs(root, ADOPT_LOG_DIR));
    headerWritten = true;
    return await runForward(root, header, new Journal(abs(root, journalRel(id))), opts.crash, []);
  } finally {
    await release();
    if (!headerWritten) {
      // refused before the first write: leave no trace (folders made only for the log, the root's mtime)
      if (!adoptDirPre) await fsp.rmdir(abs(root, ADOPT_LOG_DIR)).catch(() => undefined);
      if (createdFrameDir) await fsp.rmdir(abs(root, FRAMEBACK_DIR)).catch(() => undefined);
      if (createdFrameDir) await fsp.utimes(root, rootPre.atimeMs / 1000, rootPre.mtimeMs / 1000).catch(() => undefined);
    }
  }
}

/** Check every op against the disk as it is, in order, and attach what the log needs. Throws `preflight`. */
async function preflight(root: string, plan: AdoptPlanX): Promise<LogOp[]> {
  const problems: string[] = [];
  const willExist = new Set<string>();
  const gone = new Set<string>();
  const rootSt = await fsp.stat(root);
  const out: LogOp[] = [];
  const dirOk = async (rel: string): Promise<{ ok: boolean; dev?: number }> => {
    if (rel === "" || rel === ".") return { ok: true, dev: rootSt.dev };
    if (willExist.has(rel)) return { ok: true, dev: rootSt.dev };
    const r = await safeResolve(root, rel);
    if (!r.ok) return { ok: false };
    const st = await lst(abs(root, rel));
    return st?.isDirectory() ? { ok: true, dev: st.dev } : { ok: false };
  };
  for (const [i, o] of plan.ops.entries()) {
    const base = { i, op: o.op, from: o.from, to: o.to, why: o.why, group: o.group, role: o.role };
    if (o.op === "mkdir") {
      if (await lst(abs(root, o.to))) problems.push(`mkdir ${o.to}: already exists`);
      else if (!(await dirOk(path.posix.dirname(o.to))).ok) problems.push(`mkdir ${o.to}: parent folder missing or unsafe`);
      willExist.add(o.to);
      out.push({ ...base, inverse: `remove the folder ${o.to}/ if it is still empty` });
    } else if (o.op === "move") {
      const st = await lst(abs(root, o.from!));
      const fr = await safeResolve(root, o.from!);
      if (!st || !fr.ok) {
        problems.push(`move ${o.from}: source missing or unsafe`);
        continue;
      }
      if (st.isSymbolicLink() || (!st.isFile() && !st.isDirectory())) problems.push(`move ${o.from}: not a regular file or folder`);
      if (st.isDirectory() && o.role !== "review") problems.push(`move ${o.from}: only review folders move as folders`);
      if (gone.has(o.from!)) problems.push(`move ${o.from}: moved twice`);
      if ((await lst(abs(root, o.to))) || willExist.has(o.to)) problems.push(`move ${o.from}: target ${o.to} exists`);
      const pd = await dirOk(path.posix.dirname(o.to));
      if (!pd.ok) problems.push(`move ${o.from}: target folder of ${o.to} missing or unsafe`);
      else if (pd.dev !== st.dev) problems.push(`move ${o.from}: target is on another volume (adopt never copies)`);
      gone.add(o.from!);
      out.push({ ...base, src: idOf(st), review: o.role === "review" || undefined, inverse: `move ${o.to} back to ${o.from}` });
    } else if (o.op === "write-manifest") {
      if (await lst(abs(root, o.to))) problems.push(`${o.to}: already exists`);
      const text = `${JSON.stringify(o.content, null, 2)}\n`;
      out.push({ ...base, text, sha1: sha1(text), inverse: `delete ${o.to} if it is still exactly what adopt wrote` });
    } else if (o.op === "rewrite-review") {
      // review.json is still at its pre-move place (`from`); the rewrite runs after the move, at `to`
      const backup = o.backup!;
      const preBackup = `${o.from}.bak`;
      let buf: Buffer;
      try {
        buf = await fsp.readFile(abs(root, o.from!));
      } catch {
        problems.push(`rewrite ${o.from}: cannot read it`);
        continue;
      }
      if (await lst(abs(root, preBackup))) problems.push(`rewrite ${o.from}: ${path.posix.basename(preBackup)} already exists`);
      let json: Record<string, unknown>;
      try {
        json = JSON.parse(buf.toString("utf8"));
      } catch {
        problems.push(`rewrite ${o.from}: not valid JSON`);
        continue;
      }
      for (const e of o.edits ?? []) if (!setField(json, e.field, e.from, e.to)) problems.push(`rewrite ${o.from}: ${e.field} is not '${e.from}' any more`);
      const newText = `${JSON.stringify(json, null, 2)}\n`;
      const st = await fsp.lstat(abs(root, o.from!));
      out.push({
        ...base,
        rewrite: { backup, edits: o.edits ?? [], origSha1: sha1(buf), origIno: st.ino, newText, newSha1: sha1(newText) },
        inverse: `put ${path.posix.basename(backup)} back as ${REVIEW_FILE} if ${REVIEW_FILE} is still exactly what adopt wrote`,
      });
    }
  }
  if (problems.length) throw new AdoptError("preflight", "the plan cannot be applied to the disk as it is now; nothing was written", problems);
  return out;
}

/** every existing folder whose mtime the apply changes: the root, the parents of sources and targets, moved folders */
async function touchedDirs(root: string, ops: LogOp[]): Promise<LogHeader["dirs"]> {
  const set = new Set<string>([""]);
  const addParents = (rel: string) => {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) set.add(parts.slice(0, i).join("/"));
  };
  for (const o of ops) {
    if (o.from) addParents(o.from);
    addParents(o.to);
    if (o.op === "move" && o.src?.kind === "dir") set.add(o.from!);
  }
  const out: LogHeader["dirs"] = [];
  for (const rel of [...set].sort()) {
    const st = await lst(abs(root, rel));
    if (st?.isDirectory()) out.push({ path: rel, ino: st.ino, atimeMs: st.atimeMs, mtimeMs: st.mtimeMs });
  }
  return out;
}

async function runForward(root: string, h: LogHeader, j: Journal, crash: CrashHook | undefined, notes: string[]): Promise<AdoptResult> {
  let applied = 0;
  for (const o of h.ops) {
    const s = await opState(root, o);
    if (s.state === "applied") {
      applied++;
      continue;
    }
    if (s.state === "conflict") {
      await j.append({ ev: "stopped", i: o.i, reason: s.why! });
      throw new AdoptError("stopped", `stopped at op ${o.i + 1}/${h.ops.length}: ${s.why}; nothing after it was done. Run --resume after fixing it, or --undo`, [s.why!], headerRel(h.id));
    }
    crash?.("apply", o.i, "before");
    await j.append({ ev: "begin", i: o.i });
    try {
      crash?.("apply", o.i, "mid");
      await applyOp(root, o, h.id, s.state === "half");
    } catch (e) {
      if (e instanceof CrashSim) throw e;
      const reason = e instanceof AdoptError ? e.message : `${(e as Error).message}`;
      await j.append({ ev: "stopped", i: o.i, reason });
      throw new AdoptError("stopped", `stopped at op ${o.i + 1}/${h.ops.length} (${o.op} ${o.from ?? o.to}): ${reason}. Run --resume after fixing it, or --undo`, [reason], headerRel(h.id));
    }
    await j.append({ ev: "done", i: o.i });
    crash?.("apply", o.i, "after");
    applied++;
  }
  await j.append({ ev: "complete" });
  return { log: headerRel(h.id), id: h.id, applied, ops: h.ops.length, state: "complete", notes };
}

/** thrown by test crash hooks: unwinds without journaling anything, like a killed process */
export class CrashSim extends Error {}

// ----------------------------------------------------------------- resume ----

/** Continue an unfinished apply from its log (after a crash or a stop). */
export async function resumeAdopt(dirArg: string, log: string, opts: AdoptRunOptions = {}): Promise<AdoptResult> {
  const now = opts.now ?? Date.now;
  const quietMs = opts.quietMs ?? ADOPT_QUIET_MS;
  const root = await fsp.realpath(path.resolve(dirArg));
  const id = logIdOf(log);
  const h = await readHeader(root, id);
  const release = await acquireProjectLock(root, id);
  try {
    const j = new Journal(abs(root, journalRel(id)));
    const st = stateOf(await readJournal(abs(root, journalRel(id))));
    if (st === "complete") throw new AdoptError("nothing_to_do", "this adopt already completed");
    if (st === "undone") throw new AdoptError("nothing_to_do", "this adopt was undone; plan and apply again instead");
    await cleanupTemps(root, h);
    // pending review moves must be quiet too
    const busy: string[] = [];
    for (const o of h.ops) if (o.op === "move" && o.review && (await opState(root, o)).state === "pending") busy.push(...(await reviewBusy(root, o.from!, now(), quietMs)));
    if (busy.length) throw new AdoptError("busy", "a review that would move may be in use right now", busy, headerRel(id));
    await j.append({ ev: "resume" });
    return await runForward(root, h, j, opts.crash, []);
  } finally {
    await release();
  }
}

// ------------------------------------------------------------------- undo ----

/**
 * Revert an adopt (complete, stopped or crashed) in reverse order. Each op is checked first; the first conflict stops
 * the undo (journaled, `code: "stopped"`). Re-running undo continues where it stopped. On success the recorded
 * folder mtimes are restored.
 */
export async function undoAdopt(dirArg: string, log: string, opts: AdoptRunOptions = {}): Promise<AdoptResult> {
  const root = await fsp.realpath(path.resolve(dirArg));
  const id = logIdOf(log);
  const h = await readHeader(root, id);
  const release = await acquireProjectLock(root, id);
  const notes: string[] = [];
  try {
    const jfile = abs(root, journalRel(id));
    const journal = await readJournal(jfile);
    if (stateOf(journal) === "undone") throw new AdoptError("nothing_to_do", "this adopt was already undone");
    const j = new Journal(jfile);
    await cleanupTemps(root, h);
    await j.append({ ev: "undo" });
    // ops that may have run: up to the last one begun (a crash can leave the next one half-done)
    let last = -1;
    for (const e of journal) if ((e.ev === "begin" || e.ev === "done") && e.i > last) last = e.i;
    let reverted = 0;
    for (const o of [...h.ops].reverse()) {
      if (o.i > last) continue;
      const s = await opState(root, o);
      if (s.state === "pending") continue; // never ran, or already reverted
      if (s.state === "conflict") {
        await j.append({ ev: "undo-stopped", i: o.i, reason: s.why! });
        throw new AdoptError("stopped", `undo stopped at op ${o.i + 1}/${h.ops.length} (${o.op} ${o.to}): ${s.why}. Ops after it were reverted, this one and earlier ones were not; fix it and run --undo again`, [s.why!], headerRel(id));
      }
      if (o.op === "move" && o.src!.kind === "file") {
        const t = await lst(abs(root, o.to));
        if (s.state === "applied" && !sameFile(t, o.src!)) notes.push(`${o.to} changed after adopt (size or mtime); moved back as it is now`);
      }
      opts.crash?.("undo", o.i, "before");
      await j.append({ ev: "undo-begin", i: o.i });
      try {
        opts.crash?.("undo", o.i, "mid");
        await revertOp(root, o, id, s.state);
      } catch (e) {
        if (e instanceof CrashSim) throw e;
        const reason = e instanceof AdoptError ? e.message : (e as Error).message;
        await j.append({ ev: "undo-stopped", i: o.i, reason });
        throw new AdoptError("stopped", `undo stopped at op ${o.i + 1}/${h.ops.length}: ${reason}`, [reason], headerRel(id));
      }
      await j.append({ ev: "undo-done", i: o.i });
      opts.crash?.("undo", o.i, "after");
      reverted++;
    }
    // folder mtimes back, deepest first (only folders that are still the same inode)
    // (utimes on a folder never changes its parent, and the journal lives in .frameback/: order does not matter)
    for (const d of h.dirs) {
      const st = await lst(abs(root, d.path));
      if (st?.isDirectory() && st.ino === d.ino) await fsp.utimes(abs(root, d.path), d.atimeMs / 1000, d.mtimeMs / 1000);
    }
    await j.append({ ev: "undone" });
    if (h.createdFrameDir) notes.push(`${FRAMEBACK_DIR}/ was created by this adopt and is kept with the log (${headerRel(id)}) as the audit trail; delete it by hand if you do not want it`);
    return { log: headerRel(id), id, applied: reverted, ops: h.ops.length, state: "undone", notes };
  } finally {
    await release();
  }
}
