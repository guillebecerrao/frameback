/**
 * Frameback core store — the ONLY module that writes review files.
 *
 * Guarantees (see docs/PROTOCOL.md):
 *  - every mutation is a read-modify-write under a per-review lock (mkdir-based, stale locks are stolen)
 *  - JSON files are written atomically (tmp + rename)
 *  - write order on create: snapshot -> comment -> event
 *  - events.ndjson is append-only with a monotonically increasing `seq` (starting at 1)
 */
import { isDraftTimeline } from "./drafts.js";
import { fireWebhook } from "./webhook.js";
import { promises as fs, constants as fsc } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { OwnerEdit, VideoStatus } from "./api.js";
import { POST_LIMITS } from "./post.js";
import { remapAnchor, sourceAt } from "./remap.js";
import { awaitsAnswer, coveredMessages, isOpenComment, isStale } from "./review-tally.js";
import { resolveProposal } from "./script.js";
import { assetReviewStem, reviewableAssetName } from "./assets.js";
import {
  SCHEMA_VERSION,
  Comment,
  NewComment,
  CommentPatch,
  AgentPatch,
  Review,
  Event,
  Script,
  SCRIPT_LIMITS,
  Attachment,
  AttachmentRef,
  ThreadMessage,
  type Actor,
  type Anchor,
  type AgentStatus,
  type EventType,
  EVENT_TYPES,
  type HumanStatus,
  type ReviewState,
  type ScriptStatus,
  type Timeline,
  type VideoFingerprint,
  type VideoInfo,
  type ReviewSubject,
} from "./schema.js";

// ------------------------------------------------------------------ paths ----

export const REVIEW_DIR_NAME = "review";
export const REVIEW_FILE = "review.json";
export const TIMELINE_FILE = "timeline.json";
export const SCRIPT_FILE = "script.json";
export const EVENTS_FILE = "events.ndjson";
const SEQ_FILE = ".seq";
const LOCK_DIR = ".lock";

/**
 * `<dir>/<stem>.<ext>` -> `<dir>/review/<stem>`. A publishing asset (EP-004, PROTOCOL §10.1: a versioned cover/thumb
 * image or post text) shares one review per artifact + version: `…_cover-9x16_b_v02.jpg` -> `<dir>/review/…_cover-9x16_v02`.
 */
export function reviewDirForVideo(videoPath: string): string {
  const abs = path.resolve(videoPath);
  const name = path.basename(abs);
  const asset = reviewableAssetName(name);
  const stem = (asset && assetReviewStem(asset)) ?? name.slice(0, name.length - path.extname(name).length);
  return path.join(path.dirname(abs), REVIEW_DIR_NAME, stem);
}

/**
 * Accepts a video file path, a review dir, or a review.json path and returns the absolute review dir.
 * Does not require the review to exist (callers like `watch` may wait for it).
 */
export async function resolveReviewDir(arg: string): Promise<string> {
  const abs = path.resolve(arg);
  if (path.basename(abs) === REVIEW_FILE) return path.dirname(abs);
  const st = await fs.stat(abs).catch(() => null);
  // BL-169: a live version is a folder, and its review is next to it like a video's
  if (st?.isDirectory()) return (await isLiveFolder(abs)) ? reviewDirForVideo(abs) : abs;
  if (st?.isFile()) return reviewDirForVideo(abs);
  // does not exist: a path with a video-like extension is a video, otherwise a review dir
  return path.extname(abs) ? reviewDirForVideo(abs) : abs;
}

export const p = {
  review: (dir: string) => path.join(dir, REVIEW_FILE),
  timeline: (dir: string) => path.join(dir, TIMELINE_FILE),
  script: (dir: string) => path.join(dir, SCRIPT_FILE),
  events: (dir: string) => path.join(dir, EVENTS_FILE),
  comments: (dir: string) => path.join(dir, "comments"),
  comment: (dir: string, id: string) => path.join(dir, "comments", `${id}.json`),
  snapshots: (dir: string) => path.join(dir, "snapshots"),
  snapshot: (dir: string, id: string) => path.join(dir, "snapshots", `${id}.jpg`),
};

/** Make `target` relative to the review dir, POSIX separators. */
export function relToReview(reviewDir: string, target: string): string {
  return path.relative(reviewDir, path.resolve(target)).split(path.sep).join("/");
}

/** Resolve a path stored relative to the review dir. */
export function fromReview(reviewDir: string, rel: string): string {
  return path.resolve(reviewDir, rel);
}

/**
 * Like fromReview, but the result must stay inside `reviewDir` (or, when `within` is given, inside that
 * sub-directory of it). Review folders can come from elsewhere, so stored relative paths are untrusted.
 * Returns null when the path escapes.
 */
export function insideReview(reviewDir: string, rel: string, within?: string): string | null {
  const root = path.resolve(reviewDir, within ?? ".");
  const abs = path.resolve(reviewDir, rel);
  return abs.startsWith(root + path.sep) ? abs : null;
}

// ------------------------------------------------------------------- utils ----

export const now = () => new Date().toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function exists(f: string): Promise<boolean> {
  try {
    await fs.access(f, fsc.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function atomicWrite(file: string, data: string | Buffer): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}

export async function atomicWriteJson(file: string, obj: unknown): Promise<void> {
  await atomicWrite(file, JSON.stringify(obj, null, 2) + "\n");
}

async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await fs.readFile(file, "utf8")) as T;
}

// -------------------------------------------------------------------- lock ----

/** A lock older than this is stolen. Waiters give up later than this, so a stale lock never fails a writer. */
const STALE_MS = 10_000;
/** An owner-less lock (writer crashed between mkdir and writing the owner file) goes stale much sooner. */
const ORPHAN_STALE_MS = 1_500;
const LOCK_TIMEOUT_MS = 15_000;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === "EPERM";
  }
}

/** Run `fn` while holding the review lock. Re-entrant within the same call chain is NOT supported. */
export async function withLock<T>(reviewDir: string, fn: () => Promise<T>): Promise<T> {
  await fs.mkdir(reviewDir, { recursive: true });
  const lock = path.join(reviewDir, LOCK_DIR);
  const started = Date.now();
  let delay = 5;
  for (;;) {
    try {
      await fs.mkdir(lock);
      await fs.writeFile(path.join(lock, "owner"), JSON.stringify({ pid: process.pid, at: now() }));
      break;
    } catch (e: any) {
      if (e?.code !== "EEXIST") throw e;
      // stale? (owner dead, or lock older than STALE_MS)
      try {
        const st = await fs.stat(lock);
        let ownerPid: number | null = null;
        try {
          ownerPid = JSON.parse(await fs.readFile(path.join(lock, "owner"), "utf8")).pid ?? null;
        } catch {
          /* owner file not written yet */
        }
        const age = Date.now() - st.mtimeMs;
        const old = age > (ownerPid === null ? ORPHAN_STALE_MS : STALE_MS);
        const dead = ownerPid !== null && ownerPid !== process.pid && !pidAlive(ownerPid);
        if (old || dead) {
          await fs.rm(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue; // lock vanished between mkdir and stat: retry immediately
      }
      if (Date.now() - started > LOCK_TIMEOUT_MS) {
        throw new Error(`timed out waiting for lock ${lock}`);
      }
      await sleep(delay + Math.random() * delay);
      delay = Math.min(delay * 2, 100);
    }
  }
  try {
    return await fn();
  } finally {
    await fs.rm(lock, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ events ----

/** Append an event. MUST be called while holding the lock. */
async function appendEventLocked(
  reviewDir: string,
  e: { type: EventType; review: string; actor: Actor; commentId?: string; data?: Record<string, unknown> },
): Promise<Event> {
  const seqFile = path.join(reviewDir, SEQ_FILE);
  let last = 0;
  try {
    last = parseInt(await fs.readFile(seqFile, "utf8"), 10) || 0;
  } catch {
    last = await lastSeqFromLog(reviewDir);
  }
  const ev: Event = Event.parse({ seq: last + 1, at: now(), ...e });
  await fs.appendFile(p.events(reviewDir), JSON.stringify(ev) + "\n");
  await atomicWrite(seqFile, String(ev.seq));
  fireWebhook(ev, reviewDir);
  return ev;
}

async function lastSeqFromLog(reviewDir: string): Promise<number> {
  const evs = await readEvents(reviewDir, 0);
  return evs.length ? evs[evs.length - 1].seq : 0;
}

/** Events with seq > sinceSeq. Only complete (newline-terminated) lines are returned. */
const warnedUnknownEvents = new Set<string>();

export async function readEvents(reviewDir: string, sinceSeq = 0): Promise<Event[]> {
  let raw: string;
  try {
    raw = await fs.readFile(p.events(reviewDir), "utf8");
  } catch {
    return [];
  }
  const end = raw.lastIndexOf("\n");
  if (end < 0) return [];
  const out: Event[] = [];
  for (const line of raw.slice(0, end).split("\n")) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line) as Event;
      // forward compatibility: an event type this version does not know (added later) is skipped, one warning per file
      if (!(EVENT_TYPES as readonly string[]).includes(ev.type)) {
        if (!warnedUnknownEvents.has(reviewDir)) {
          warnedUnknownEvents.add(reviewDir);
          console.warn(`frameback: ignoring unknown event type '${String(ev.type)}' in ${p.events(reviewDir)}`);
        }
        continue;
      }
      if (ev.seq > sinceSeq) out.push(ev);
    } catch {
      /* skip corrupt line */
    }
  }
  return out;
}

export async function lastSeq(reviewDir: string): Promise<number> {
  try {
    return parseInt(await fs.readFile(path.join(reviewDir, SEQ_FILE), "utf8"), 10) || 0;
  } catch {
    return lastSeqFromLog(reviewDir);
  }
}

// ------------------------------------------------------------------ review ----

export interface FrozenTimeline {
  timeline: Timeline;
  origin: string;
  sourceFile?: string | null; // absolute path of the sidecar / edl used
  sourceMtime?: string | null;
  /** BL-119: sha1 of the source file's bytes (sidecars), to tell a changed sidecar from a touched one */
  sourceHash?: string | null;
  approximate?: boolean;
  warnings?: string[];
}

/** A resolved script ready to freeze (see resolveScript in script-source.ts). */
export interface FrozenScript {
  script: Script;
  status: ScriptStatus;
  sourceFile?: string | null; // absolute path of the sidecar used
  sourceMtime?: string | null;
  /** BL-119: sha1 of the sidecar's bytes */
  sourceHash?: string | null;
  warnings?: string[];
}

export interface OpenReviewOptions {
  /** metadata known about the video (duration/fps/size); merged into review.video */
  videoInfo?: Partial<Omit<VideoInfo, "file">>;
  /** resolved timeline to freeze into the review dir — used when the review is created, or when `refreshTimeline` is set */
  timeline?: FrozenTimeline | null;
  /** re-freeze `timeline` into an existing review (explicit --edl / --timeline); the timeline is advisory */
  refreshTimeline?: boolean;
  /** resolved script to freeze into the review dir — used when the review is created, or when `refreshScript` is set */
  script?: FrozenScript | null;
  /** re-freeze `script` into an existing review (explicit --script); advisory, like the timeline */
  refreshScript?: boolean;
  /** stem of the version this review was carried from */
  previous?: string | null;
}

/**
 * BL-118: what the timeline freezer keeps, recorded in `review.timeline.level`. 3 = also keeps `muted` (BL-163); 2 = keeps `multicam` and `speakers`
 * (Frameback 0.2.0 dropped them: a review frozen then shows its sidecar as changed when it carries either, so the owner
 * can load it; see sidecarsStatus). Raise it, and list the new keys in `TIMELINE_KEYS_BY_LEVEL`, when the freezer learns
 * to keep more.
 */
export const TIMELINE_LEVEL = 3;
/**
 * BL-161: keys of the timeline that only show things (lanes, names, colours) and move no comment. They follow the
 * review's own sidecar without "Load it" (core/sidecars.ts `syncSidecarDisplay`).
 */
export const TIMELINE_DISPLAY_KEYS = ["multicam", "speakers", "muted"] as const;

/** Write the frozen timeline into the review dir; returns the `review.timeline` reference. MUST hold the lock. */
async function freezeTimelineInto(dir: string, tl: FrozenTimeline): Promise<NonNullable<Review["timeline"]>> {
  // BL-164: a draft stays a draft: the copy it replaces was one, or this one is
  const was = await readJson<{ quality?: unknown }>(p.timeline(dir)).catch(() => null);
  if (isDraftQuality(was?.quality) || isDraftQuality(tl.timeline.quality)) await markDraftLocked(dir, "frozen");
  await atomicWriteJson(p.timeline(dir), tl.timeline);
  return {
    file: TIMELINE_FILE,
    origin: tl.origin,
    sourceFile: tl.sourceFile ? relToReview(dir, tl.sourceFile) : null,
    sourceMtime: tl.sourceMtime ?? null,
    ...(tl.sourceHash ? { sourceHash: tl.sourceHash } : {}),
    level: TIMELINE_LEVEL,
    approximate: tl.approximate ?? false,
    warnings: tl.warnings ?? [],
  };
}

/** Write the frozen script into the review dir; returns the `review.script` reference. MUST hold the lock. */
async function freezeScriptInto(dir: string, sc: FrozenScript): Promise<NonNullable<Review["script"]>> {
  await atomicWriteJson(p.script(dir), sc.script);
  return {
    file: SCRIPT_FILE,
    sourceFile: sc.sourceFile ? relToReview(dir, sc.sourceFile) : null,
    sourceMtime: sc.sourceMtime ?? null,
    ...(sc.sourceHash ? { sourceHash: sc.sourceHash } : {}),
    status: sc.status,
    warnings: sc.warnings ?? [],
    scriptId: sc.script.scriptId,
    version: sc.script.version,
  };
}

/** BL-119: what happened to one comment's script anchor when the sidecars were re-frozen (see core/sidecars.ts). */
export type ReanchorOutcome = "kept" | "moved" | "detached";
export type Reanchor = (anchor: Anchor, frozen: { timeline: Timeline | null; script: Script | null }) => { anchor: Anchor; outcome: ReanchorOutcome } | null;

/**
 * BL-119 (PROTOCOL §8.10): re-freeze the timeline and/or script of an existing review from sidecars that appeared or
 * changed after it was created, and re-anchor its script-anchored comments in the same locked step, so a comment never
 * points into a document that is not the frozen one. `reanchor` returns null for a comment it leaves alone. Emits
 * `review.sidecars_reloaded` (actor human) with the ids of the comments that moved or were detached.
 */
export async function refreezeSidecars(
  reviewDir: string,
  input: { timeline?: FrozenTimeline | null; script?: FrozenScript | null; reanchor: Reanchor },
): Promise<{ review: Review; kept: string[]; moved: string[]; detached: string[] }> {
  return withLock(reviewDir, async () => {
    let review = Review.parse(await readJson(p.review(reviewDir)));
    if (review.subject && review.subject.kind !== "video") throw new StoreError("invalid", "only a video review has sidecars");
    const t = now();
    if (input.timeline) review = { ...review, timeline: await freezeTimelineInto(reviewDir, input.timeline) };
    if (input.script) review = { ...review, script: await freezeScriptInto(reviewDir, input.script) };
    review = Review.parse({ ...review, updatedAt: t });
    await atomicWriteJson(p.review(reviewDir), review);
    const frozen = { timeline: await readTimeline(reviewDir), script: await readScript(reviewDir) };
    const kept: string[] = [], moved: string[] = [], detached: string[] = [];
    for (const c of await listComments(reviewDir)) {
      const r = input.reanchor(c.anchor, frozen);
      if (!r) continue;
      (r.outcome === "kept" ? kept : r.outcome === "moved" ? moved : detached).push(c.id);
      if (JSON.stringify(r.anchor) === JSON.stringify(c.anchor)) continue;
      await atomicWriteJson(p.comment(reviewDir, c.id), Comment.parse({ ...c, anchor: r.anchor, updatedAt: t }));
    }
    await appendEventLocked(reviewDir, {
      type: "review.sidecars_reloaded",
      review: review.id,
      actor: "human",
      data: {
        timeline: input.timeline ? { origin: input.timeline.origin, sourceHash: input.timeline.sourceHash ?? null } : null,
        script: input.script ? { scriptId: input.script.script.scriptId, version: input.script.script.version, status: input.script.status } : null,
        kept: kept.length,
        moved,
        detached,
      },
    });
    return { review, kept, moved, detached };
  });
}

/**
 * BL-161: put the display keys of the review's timeline sidecar into the frozen copy (no comment is touched, no event).
 * `expect` is the `review.timeline` the caller compared with: if it changed meanwhile (a "Load it"), nothing is written.
 * `source` (the sidecar's mtime and hash) is recorded only when everything but the display keys is the same, so the
 * sidecar then counts as `same`. Returns whether anything was written.
 */
export async function refreezeTimelineDisplay(
  reviewDir: string,
  input: { expect: Review["timeline"]; display: Partial<Pick<Timeline, (typeof TIMELINE_DISPLAY_KEYS)[number]>>; source: { sourceMtime: string | null; sourceHash: string | null } | null },
): Promise<boolean> {
  return withLock(reviewDir, async () => {
    const review = Review.parse(await readJson(p.review(reviewDir)));
    const ref = review.timeline;
    if (!ref || JSON.stringify(ref) !== JSON.stringify(input.expect)) return false;
    const file = insideReview(reviewDir, ref.file);
    if (!file) return false;
    const frozen = await readJson<Record<string, unknown>>(file);
    const next: Record<string, unknown> = { ...frozen };
    for (const k of TIMELINE_DISPLAY_KEYS) {
      if (input.display[k] == null) delete next[k];
      else next[k] = input.display[k];
    }
    const shown = TIMELINE_DISPLAY_KEYS.map((k) => next[k] ?? null);
    const displayHash = createHash("sha1").update(JSON.stringify(shown)).digest("hex");
    const nextRef = { ...ref, level: TIMELINE_LEVEL, displayHash, ...(input.source ?? {}) };
    if (JSON.stringify(next) === JSON.stringify(frozen) && JSON.stringify(nextRef) === JSON.stringify(ref)) return false;
    await atomicWriteJson(file, next); // the display values come parsed from the sidecar; the rest is the frozen copy
    await atomicWriteJson(p.review(reviewDir), Review.parse({ ...review, timeline: nextRef }));
    return true;
  });
}

export async function reviewExists(reviewDir: string): Promise<boolean> {
  return exists(p.review(reviewDir));
}

export async function readReview(reviewDir: string): Promise<Review> {
  return Review.parse(await readJson(p.review(reviewDir)));
}

/** Absolute path of the reviewed video. */
export async function videoPathOf(reviewDir: string): Promise<string> {
  const r = await readReview(reviewDir);
  return fromReview(reviewDir, r.video.file);
}

/**
 * BL-169: `piece_v02.mp4` and `piece_v02.round` share `review/piece_v02` (one version counter for both), so whoever
 * comes second is refused. Videos against videos are not concerned. Call under the review's lock, before any write.
 */
async function assertNotSharedWithRound(dir: string, review: Review, arriving: string): Promise<void> {
  const held = fromReview(dir, review.video.file);
  if (![held, arriving].some((f) => f.endsWith(".round"))) return;
  const real = (f: string) => fs.realpath(f).catch(() => path.resolve(f));
  if ((await real(held)) === (await real(arriving))) return;
  throw new StoreError("conflict", `review/${path.basename(dir)} already belongs to ${path.basename(held)}: a video and a live version cannot share a version number. Use the next version number.`);
}

/**
 * Create the review for `videoPath` if missing (emits `review.opened`), or return the existing one
 * (merging any new videoInfo). The timeline is frozen only at creation.
 */
export async function openReview(videoPath: string, opts: OpenReviewOptions = {}): Promise<{ dir: string; review: Review; created: boolean }> {
  const dir = reviewDirForVideo(videoPath);
  return withLock(dir, async () => {
    const freeze = (tl: FrozenTimeline) => freezeTimelineInto(dir, tl);
    const freezeScript = (sc: FrozenScript) => freezeScriptInto(dir, sc);
    if (await exists(p.review(dir))) {
      let review = Review.parse(await readJson(p.review(dir)));
      await assertNotSharedWithRound(dir, review, videoPath);
      if (opts.refreshScript && opts.script) {
        review = { ...review, script: await freezeScript(opts.script), updatedAt: now() };
        await atomicWriteJson(p.review(dir), review);
      }
      if (opts.refreshTimeline && opts.timeline) {
        review = { ...review, timeline: await freeze(opts.timeline), updatedAt: now() };
        await atomicWriteJson(p.review(dir), review);
      }
      if (opts.videoInfo) {
        const merged = { ...review.video };
        for (const [k, v] of Object.entries(opts.videoInfo)) {
          if (v !== undefined && v !== null && (merged as any)[k] == null) (merged as any)[k] = v;
        }
        if (JSON.stringify(merged) !== JSON.stringify(review.video)) {
          review = { ...review, video: merged, updatedAt: now() };
          await atomicWriteJson(p.review(dir), review);
        }
      }
      return { dir, review, created: false };
    }
    const t = now();
    let timelineRef: Review["timeline"] = null;
    if (opts.timeline) {
      timelineRef = await freeze(opts.timeline);
    }
    let scriptRef: Review["script"] = null;
    if (opts.script) scriptRef = await freezeScript(opts.script);
    const review: Review = Review.parse({
      schemaVersion: SCHEMA_VERSION,
      id: path.basename(dir),
      video: {
        file: relToReview(dir, videoPath),
        duration: opts.videoInfo?.duration ?? null,
        fps: opts.videoInfo?.fps ?? null,
        width: opts.videoInfo?.width ?? null,
        height: opts.videoInfo?.height ?? null,
        fingerprint: await fingerprintVideo(videoPath).catch(() => null),
      },
      timeline: timelineRef,
      script: scriptRef,
      state: "reviewing",
      round: 1,
      previous: opts.previous ?? null,
      nextVideo: null,
      createdAt: t,
      submittedAt: null,
      updatedAt: t,
    });
    await fs.mkdir(p.comments(dir), { recursive: true });
    await atomicWriteJson(p.review(dir), review);
    await appendEventLocked(dir, {
      type: "review.opened",
      review: review.id,
      actor: "system",
      data: { video: review.video.file },
    });
    return { dir, review, created: true };
  });
}

// ------------------------------------------------------------ fingerprint ----

const FINGERPRINT_CHUNK = 64 * 1024;

/** size + mtime + a hash of the first and last 64 KB: cheap even for multi-GB files. */
export async function fingerprintVideo(file: string): Promise<VideoFingerprint> {
  const fh = await fs.open(file, "r");
  try {
    const st = await fh.stat();
    const hash = createHash("sha1");
    const buf = Buffer.alloc(FINGERPRINT_CHUNK);
    const head = await fh.read(buf, 0, FINGERPRINT_CHUNK, 0);
    hash.update(buf.subarray(0, head.bytesRead));
    if (st.size > FINGERPRINT_CHUNK) {
      const start = Math.max(FINGERPRINT_CHUNK, st.size - FINGERPRINT_CHUNK);
      const tail = await fh.read(buf, 0, FINGERPRINT_CHUNK, start);
      hash.update(buf.subarray(0, tail.bytesRead));
    }
    return { size: st.size, mtimeMs: Math.round(st.mtimeMs), hash: hash.digest("hex") };
  } finally {
    await fh.close();
  }
}

/** Same content as far as the fingerprint can tell. A different mtime alone (e.g. `touch`) is not a change. */
export function sameVideo(a: VideoFingerprint, b: VideoFingerprint): boolean {
  return a.size === b.size && a.hash === b.hash;
}

/**
 * Compare the video on disk with the fingerprint saved when the review was opened. A review without a
 * fingerprint (made before this existed) adopts the current file silently. A missing file is not a change.
 */
export async function checkVideo(reviewDir: string): Promise<VideoStatus> {
  const review = await readReview(reviewDir);
  const current = await fingerprintVideo(fromReview(reviewDir, review.video.file)).catch(() => null);
  const stored = review.video.fingerprint ?? null;
  if (!stored) {
    if (current) await withLock(reviewDir, async () => {
      const r = await readReview(reviewDir);
      if (!r.video.fingerprint) await atomicWriteJson(p.review(reviewDir), { ...r, video: { ...r.video, fingerprint: current }, updatedAt: now() });
    });
    return { changed: false, stored: current, current };
  }
  return { changed: Boolean(current && !sameVideo(stored, current)), stored, current };
}

/** Accept the video as it is now (explicit `open --force`); recorded as `review.video_adopted`. */
export async function adoptVideo(reviewDir: string, actor: Actor = "human"): Promise<Review> {
  return withLock(reviewDir, async () => {
    const r = await readReview(reviewDir);
    const current = await fingerprintVideo(fromReview(reviewDir, r.video.file));
    const previous = r.video.fingerprint ?? null;
    const next: Review = { ...r, video: { ...r.video, fingerprint: current }, updatedAt: now() };
    await atomicWriteJson(p.review(reviewDir), next);
    await appendEventLocked(reviewDir, { type: "review.video_adopted", review: r.id, actor, data: { previous, current } });
    return next;
  });
}

export async function readTimeline(reviewDir: string): Promise<Timeline | null> {
  const r = await readReview(reviewDir);
  if (!r.timeline) return null;
  try {
    const file = insideReview(reviewDir, r.timeline.file);
    if (!file) return null;
    return await readJson<Timeline>(file);
  } catch {
    return null;
  }
}

/** The frozen script of a review, or null (none, unreadable, over the size limit or invalid). */
export async function readScript(reviewDir: string): Promise<Script | null> {
  const r = await readReview(reviewDir);
  if (!r.script) return null;
  try {
    const file = insideReview(reviewDir, r.script.file);
    if (!file) return null;
    if ((await fs.stat(file)).size > SCRIPT_LIMITS.maxBytes) return null;
    const parsed = Script.safeParse(await readJson(file));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function countComments(reviewDir: string) {
  const cs = await listComments(reviewDir);
  const live = cs.filter((c) => c.human.status !== "deleted");
  const by = (s: AgentStatus) => live.filter((c) => c.agent.status === s).length;
  return {
    total: live.length,
    pending: by("pending"),
    acknowledged: by("acknowledged"),
    in_progress: by("in_progress"),
    prepared: by("prepared"),
    applied: by("applied"),
    needs_info: by("needs_info"),
    declined: by("declined"),
    /** comments the reviewer reopened (the agent status is reset to pending when that happens) */
    reopened: live.filter((c) => c.human.status === "reopened").length,
    must: live.filter((c) => c.priority === "must").length,
    /** BL-158: of the total, the ones the agent opened itself: messages, not feedback to work on */
    messages: live.filter((c) => c.openedBy === "agent").length,
  };
}

/** Human presses "Process review": reviewing -> submitted. */
export async function submitReview(reviewDir: string): Promise<Review> {
  const counts = await countComments(reviewDir);
  return withLock(reviewDir, async () => {
    const r = Review.parse(await readJson(p.review(reviewDir)));
    if (r.state !== "reviewing") throw new StoreError("conflict", `review is '${r.state}', not 'reviewing'`);
    const t = now();
    const next: Review = { ...r, state: "submitted", submittedAt: t, updatedAt: t };
    await atomicWriteJson(p.review(reviewDir), next);
    await appendEventLocked(reviewDir, { type: "review.submitted", review: r.id, actor: "human", data: { counts, round: r.round } });
    return next;
  });
}

/** Human reopens a submitted review (adds more feedback): submitted|processing -> reviewing, round++. */
export async function reopenReview(reviewDir: string): Promise<Review> {
  return withLock(reviewDir, async () => {
    return backToReviewingLocked(reviewDir, Review.parse(await readJson(p.review(reviewDir))));
  });
}

/** Any state -> reviewing (round++, `review.state` event); `reviewing` is returned as is. MUST be called while holding the lock. */
async function backToReviewingLocked(reviewDir: string, r: Review): Promise<Review> {
  if (r.state === "reviewing") return r;
  if (r.state === "delivered" || r.state === "closed") {
    // A delivered/closed review stays read-only once a newer version exists (feedback belongs there).
    // Without one, it is still the latest cut, so the reviewer can reopen it to keep commenting.
    const next = r.nextVideo ? await fs.stat(fromReview(reviewDir, r.nextVideo)).catch(() => null) : null;
    if (next?.isFile()) {
      throw new StoreError("conflict", `review is '${r.state}' and a newer version exists (${r.nextVideo}): review that one instead`);
    }
  } else if (r.state !== "submitted" && r.state !== "processing") {
    throw new StoreError("conflict", `review is '${r.state}': it cannot be reopened`);
  }
  const next: Review = { ...r, state: "reviewing", round: r.round + 1, updatedAt: now() };
  await atomicWriteJson(p.review(reviewDir), next);
  await appendEventLocked(reviewDir, {
    type: "review.state", review: r.id, actor: "human", data: { state: "reviewing", reopened: true, round: next.round },
  });
  return next;
}

/** BL-169: a live version is a next version too: a `<name>_vNN.round` folder with its manifest. */
export async function isLiveFolder(abs: string): Promise<boolean> {
  return /_v\d{2,4}\.round$/.test(path.basename(abs)) && (await fs.stat(path.join(abs, "manifest.json")).then((s) => s.isFile(), () => false));
}

// BL-170: the checkboxes of a live version. `declared` = id and default of each, as the manifest says them now (so the
// review dir alone tells the choice); `chosen` = what the owner toggled.
const OPTIONS_FILE = "options.json";

export interface OptionsState {
  declared: Record<string, boolean>;
  chosen: Record<string, boolean>;
}

const flagsOf = (v: unknown): Record<string, boolean> =>
  v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter((e): e is [string, boolean] => typeof e[1] === "boolean").slice(0, 64)) : {};

export async function readOptionsState(reviewDir: string): Promise<OptionsState> {
  const file = path.join(reviewDir, OPTIONS_FILE);
  const st = await fs.lstat(file).catch(() => null);
  let raw: Record<string, unknown> = {};
  if (st?.isFile() && st.size <= 64 * 1024) {
    try {
      raw = (JSON.parse(await fs.readFile(file, "utf8")) ?? {}) as Record<string, unknown>;
    } catch {
      /* unreadable: the defaults */
    }
  }
  return { declared: flagsOf(raw.declared), chosen: flagsOf(raw.chosen) };
}

/** An option's value: what was toggled, else its default. Own keys only: `constructor` and `toString` are valid ids. */
export function optionValue(chosen: Record<string, boolean>, id: string, fallback: boolean): boolean {
  return Object.hasOwn(chosen, id) ? chosen[id]! : fallback;
}

/** The value of every option of the review's version; null when it has none. */
export function optionValues(state: OptionsState): Record<string, boolean> | null {
  const ids = Object.keys(state.declared);
  return ids.length ? Object.fromEntries(ids.map((id) => [id, optionValue(state.chosen, id, state.declared[id]!)])) : null;
}

/** Records what the manifest declares (and, carried from the previous version, what was chosen). Writes only a change. */
export async function declareOptions(reviewDir: string, declared: Record<string, boolean>, carried?: Record<string, boolean>): Promise<OptionsState> {
  return withLock(reviewDir, async () => {
    const was = await readOptionsState(reviewDir);
    const next: OptionsState = { declared, chosen: { ...carried, ...was.chosen } };
    if (JSON.stringify(next) !== JSON.stringify(was)) await atomicWriteJson(path.join(reviewDir, OPTIONS_FILE), next);
    return next;
  });
}

/** The owner's toggle of one declared option. The same value again writes nothing. */
export async function setOption(reviewDir: string, id: string, value: boolean): Promise<OptionsState> {
  return withLock(reviewDir, async () => {
    const was = await readOptionsState(reviewDir);
    if (!Object.hasOwn(was.declared, id)) throw new StoreError("invalid", "this version has no such option");
    if (optionValues(was)![id] === value) return was;
    const next: OptionsState = { ...was, chosen: { ...was.chosen, [id]: value } };
    await atomicWriteJson(path.join(reviewDir, OPTIONS_FILE), next);
    const r = Review.parse(await readJson(p.review(reviewDir)));
    await appendEventLocked(reviewDir, { type: "review.options_changed", review: r.id, actor: "human", data: { options: optionValues(next) } });
    return next;
  });
}

// BL-176: the owner's volume of each audio track of a live version, in whole dB added to the track's own gain.
const VOLUMES_FILE = "volumes.json";
export const VOLUME_MIN = -24, VOLUME_MAX = 12;
/** Ids kept for later versions, this version's own first. */
const VOLUME_IDS = 64;

export interface VolumesState {
  /** the ids of this version's tracks; null when its audio is one mix (or none) */
  tracks: string[] | null;
  /** what the owner set, also for ids this version does not have: they are carried on */
  volumes: Record<string, number>;
}

const volumesOf = (v: unknown): Record<string, number> =>
  v && typeof v === "object"
    ? Object.fromEntries(Object.entries(v).filter((e): e is [string, number] => Number.isInteger(e[1]) && (e[1] as number) >= VOLUME_MIN && (e[1] as number) <= VOLUME_MAX).slice(0, VOLUME_IDS))
    : {};

export async function readVolumesState(reviewDir: string): Promise<VolumesState> {
  const file = path.join(reviewDir, VOLUMES_FILE);
  const st = await fs.lstat(file).catch(() => null);
  let raw: Record<string, unknown> = {};
  if (st?.isFile() && st.size <= 64 * 1024) {
    try {
      raw = (JSON.parse(await fs.readFile(file, "utf8")) ?? {}) as Record<string, unknown>;
    } catch {
      /* unreadable: nothing set */
    }
  }
  const tracks = Array.isArray(raw.tracks) ? raw.tracks.filter((id): id is string => typeof id === "string").slice(0, VOLUME_IDS) : null;
  return { tracks, volumes: volumesOf(raw.volumes) };
}

/** A track's volume: what was set, else 0. Own keys only: `constructor` is a valid id. */
export function volumeValue(volumes: Record<string, number>, id: string): number {
  return Object.hasOwn(volumes, id) ? volumes[id]! : 0;
}

/**
 * The volumes to tell of a review's version: one for each of its tracks; with a single mix, the ones carried from earlier
 * versions (the producer bakes them in). Null when there is nothing to tell.
 */
export function volumeValues(state: VolumesState): Record<string, number> | null {
  if (state.tracks) return Object.fromEntries(state.tracks.map((id) => [id, volumeValue(state.volumes, id)]));
  return Object.keys(state.volumes).length ? state.volumes : null;
}

/** Records the version's tracks (and, carried from an earlier version, its volumes). Writes only a change. */
export async function declareVolumes(reviewDir: string, tracks: string[] | null, carried?: Record<string, number>): Promise<VolumesState> {
  return withLock(reviewDir, async () => {
    const was = await readVolumesState(reviewDir);
    const all = { ...carried, ...was.volumes };
    const first = (tracks ?? []).filter((id) => Object.hasOwn(all, id));
    const ids = [...first, ...Object.keys(all).filter((id) => !first.includes(id))].slice(0, VOLUME_IDS);
    const next: VolumesState = { tracks, volumes: Object.fromEntries(ids.map((id) => [id, all[id]!])) };
    if (JSON.stringify(next) !== JSON.stringify(was)) await atomicWriteJson(path.join(reviewDir, VOLUMES_FILE), next);
    return next;
  });
}

/** The owner's volume of one track of the version. The same value again writes nothing. */
export async function setVolume(reviewDir: string, id: string, db: number): Promise<VolumesState> {
  return withLock(reviewDir, async () => {
    const was = await readVolumesState(reviewDir);
    if (!was.tracks?.includes(id)) throw new StoreError("invalid", "this version has no such track");
    if (!Number.isInteger(db) || db < VOLUME_MIN || db > VOLUME_MAX) throw new StoreError("invalid", `db must be a whole number from ${VOLUME_MIN} to ${VOLUME_MAX}`);
    if (volumeValue(was.volumes, id) === db) return was;
    // first: it is kept when the ids pass their cap
    const rest = Object.entries(was.volumes).filter(([other]) => other !== id).slice(0, VOLUME_IDS - 1);
    const next: VolumesState = { ...was, volumes: { [id]: db, ...Object.fromEntries(rest) } };
    await atomicWriteJson(path.join(reviewDir, VOLUMES_FILE), next);
    const r = Review.parse(await readJson(p.review(reviewDir)));
    await appendEventLocked(reviewDir, { type: "review.volumes_changed", review: r.id, actor: "human", data: { volumes: volumeValues(next) } });
    return next;
  });
}

/** Agent/system review state transitions: processing | delivered | closed. */
export async function setReviewState(
  reviewDir: string,
  state: Extract<ReviewState, "processing" | "delivered" | "closed">,
  opts: { nextVideo?: string | null; actor?: Actor; force?: boolean; data?: Record<string, unknown> } = {},
): Promise<Review> {
  return withLock(reviewDir, async () => {
    const r = Review.parse(await readJson(p.review(reviewDir)));
    if (!opts.force) {
      // PROTOCOL §7: reviewing -> submitted (human) -> processing -> delivered; closed is terminal
      const from = r.state;
      const allowed: Record<typeof state, ReviewState[]> = {
        processing: ["submitted"],
        delivered: ["submitted", "processing"],
        closed: ["reviewing", "submitted", "processing", "delivered"],
      };
      if (!allowed[state].includes(from)) {
        throw new StoreError("conflict", `cannot set '${state}' while the review is '${from}' (allowed from: ${allowed[state].join(", ")}; pass force to override)`);
      }
      if (state === "delivered") {
        const target = opts.nextVideo ?? (r.nextVideo ? fromReview(reviewDir, r.nextVideo) : null);
        if (!target) throw new StoreError("invalid", "delivered needs the next version's file (--next-video)");
        const st = await fs.stat(target).catch(() => null);
        if (!(st?.isFile() || (await isLiveFolder(target)))) throw new StoreError("invalid", `next video not found: ${target}`);
      }
    }
    const next: Review = {
      ...r,
      state,
      nextVideo: opts.nextVideo !== undefined && opts.nextVideo !== null ? relToReview(reviewDir, opts.nextVideo) : r.nextVideo ?? null,
      updatedAt: now(),
    };
    await atomicWriteJson(p.review(reviewDir), next);
    await appendEventLocked(reviewDir, {
      type: "review.state", review: r.id, actor: opts.actor ?? "agent", data: { state, nextVideo: next.nextVideo ?? null, ...opts.data },
    });
    return next;
  });
}

/**
 * BL-141: the agent gives a sent review back because there is nothing to change: submitted|processing -> reviewing, same
 * round. `note` says why and is left as a message of the agent. The final and its reopening are never touched.
 */
export async function returnReview(reviewDir: string, note: string): Promise<Review> {
  if (!note.trim()) throw new StoreError("invalid", "giving the review back needs the reason, for the reviewer to read");
  const check = (r: Review) => {
    if (r.state !== "submitted" && r.state !== "processing") throw new StoreError("conflict", `cannot give back a review that is '${r.state}' (only 'submitted' or 'processing')`);
  };
  check(await readReview(reviewDir));
  await openAgentComment(reviewDir, note);
  return withLock(reviewDir, async () => {
    const r = Review.parse(await readJson(p.review(reviewDir)));
    check(r);
    const next: Review = { ...r, state: "reviewing", updatedAt: now() };
    await atomicWriteJson(p.review(reviewDir), next);
    await appendEventLocked(reviewDir, { type: "review.state", review: r.id, actor: "agent", data: { state: "reviewing", returned: true, round: r.round } });
    return next;
  });
}

/** The files a final operation writes in a review dir, remembered so a failure leaves them exactly as they were. Under the lock. */
async function snapshotLocked(reviewDir: string): Promise<() => Promise<void>> {
  const files = [p.review(reviewDir), path.join(reviewDir, FINAL_REOPENED_FILE), path.join(reviewDir, SEQ_FILE)];
  const before = await Promise.all(files.map((f) => fs.readFile(f, "utf8").catch(() => null)));
  const eventsSize = await fs.stat(p.events(reviewDir)).then((s) => s.size).catch(() => null);
  return async () => {
    for (const [i, f] of files.entries()) {
      const text = before[i];
      if (text === null) await fs.rm(f, { force: true });
      else await atomicWrite(f, text);
    }
    if (eventsSize === null) await fs.rm(p.events(reviewDir), { force: true });
    else await fs.truncate(p.events(reviewDir), eventsSize);
  };
}

/**
 * BL-107: record on the review that its version was approved as final (`approvedFinal` in review.json + a
 * `review.final_approved` event), under the review lock. Returns `undo`, which puts the files back exactly as
 * they were (approving as final calls it when a later step fails: no half state). The review state is not changed.
 * BL-127: a reopening of an earlier approval of this version ends here.
 */
export async function markApprovedFinal(reviewDir: string, final: { at: string; file: string; principal?: string }): Promise<{ review: Review; undo: () => Promise<void> }> {
  return withLock(reviewDir, async () => {
    const restore = await snapshotLocked(reviewDir);
    const r = Review.parse(await readJson(p.review(reviewDir)));
    const next: Review = { ...r, approvedFinal: { at: final.at, file: final.file }, updatedAt: now() };
    try {
      await atomicWriteJson(p.review(reviewDir), next);
      await fs.rm(path.join(reviewDir, FINAL_REOPENED_FILE), { force: true });
      await appendEventLocked(reviewDir, { type: "review.final_approved", review: r.id, actor: "human", data: { file: final.file, at: final.at, state: r.state } });
    } catch (e) {
      await restore().catch(() => undefined);
      throw e;
    }
    return { review: next, undo: () => withLock(reviewDir, restore) };
  });
}

// ---- BL-127: a final reopened for changes (PROTOCOL §9.9.1) ----

/**
 * The mark lives in its own file, not in review.json: an older Frameback that rewrites review.json drops the keys it does
 * not know (`frameback review --state processing` from an old CLI would silently close the reopening).
 */
export const FINAL_REOPENED_FILE = ".final-reopened.json";

export interface FinalReopenedMark {
  /** when the owner reopened it */
  at: string;
  /** `at` of the final pointer it reopens: the mark counts only while the manifest still holds THAT approval */
  approvedAt: string;
  /** the final copy that stays valid (`final/<piece>/…`) */
  file: string;
  /** newest version of the piece when it was reopened: a higher one is "a newer version" */
  latest: number;
}

/** The mark, or null (missing, not a regular file, too big, invalid, or about another text). Never follows a symlink. */
export async function readFinalReopened(reviewDir: string): Promise<FinalReopenedMark | null> {
  const f = path.join(reviewDir, FINAL_REOPENED_FILE);
  try {
    const st = await fs.lstat(f);
    if (!st.isFile() || st.size > 4096) return null;
    const m = (await readJson(f)) as FinalReopenedMark;
    return typeof m?.at === "string" && typeof m.approvedAt === "string" && typeof m.file === "string" && Number.isFinite(m.latest) ? m : null;
  } catch {
    return null;
  }
}

/** Reopen: the review is `reviewing` again and the mark is set. Idempotent for the same approval (nothing written). */
export async function markFinalReopened(reviewDir: string, final: Omit<FinalReopenedMark, "at"> & { from: string }): Promise<{ mark: FinalReopenedMark; changed: boolean }> {
  return withLock(reviewDir, async () => {
    const known = await readFinalReopened(reviewDir);
    if (known?.approvedAt === final.approvedAt) return { mark: known, changed: false };
    const restore = await snapshotLocked(reviewDir);
    try {
      const r = await backToReviewingLocked(reviewDir, Review.parse(await readJson(p.review(reviewDir))));
      const mark: FinalReopenedMark = { at: now(), approvedAt: final.approvedAt, file: final.file, latest: final.latest };
      await atomicWriteJson(path.join(reviewDir, FINAL_REOPENED_FILE), mark);
      await appendEventLocked(reviewDir, {
        type: "review.final_reopened", review: r.id, actor: "human", data: { file: final.file, from: final.from, approvedAt: final.approvedAt, round: r.round },
      });
      return { mark, changed: true };
    } catch (e) {
      await restore().catch(() => undefined);
      throw e;
    }
  });
}

/**
 * The reopening ends and the same final stays. A round already sent goes back to `reviewing` (the agent must stop).
 * Comments are never touched: the open ones stay open and are counted in the event. Idempotent.
 */
export async function clearFinalReopened(reviewDir: string, final: { file: string; from: string; approvedAt: string }): Promise<{ changed: boolean }> {
  return withLock(reviewDir, async () => {
    const known = await readFinalReopened(reviewDir);
    if (known?.approvedAt !== final.approvedAt) return { changed: false };
    const restore = await snapshotLocked(reviewDir);
    try {
      const stored = Review.parse(await readJson(p.review(reviewDir)));
      const sent = stored.state === "submitted" || stored.state === "processing";
      const r = sent ? await backToReviewingLocked(reviewDir, stored) : stored;
      const openComments = (await listComments(reviewDir)).filter(isOpenComment).length;
      await fs.rm(path.join(reviewDir, FINAL_REOPENED_FILE), { force: true });
      await appendEventLocked(reviewDir, { type: "review.final_kept", review: r.id, actor: "human", data: { ...final, openComments } });
      return { changed: true };
    } catch (e) {
      await restore().catch(() => undefined);
      throw e;
    }
  });
}

// ---- BL-164: drafts (PROTOCOL §9.9.2) ----

/**
 * Written into a review dir the first time its frozen timeline is (or was, before a "Load it") a draft. Never removed:
 * a version once a draft stays a draft, whatever its sidecar says later.
 */
export const DRAFT_MARK_FILE = ".draft.json";

/** `quality` says draft: any case, spaces around. */
export const isDraftQuality = (q: unknown): boolean => isDraftTimeline({ quality: q });

/** Whether the review dir carries the draft mark (a regular file, never a symlink). */
export async function hasDraftMark(reviewDir: string): Promise<boolean> {
  const st = await fs.lstat(path.join(reviewDir, DRAFT_MARK_FILE)).catch(() => null);
  return !!st?.isFile();
}

/** MUST hold the review lock. True when the mark was written now. */
async function markDraftLocked(reviewDir: string, why: string): Promise<boolean> {
  if (await hasDraftMark(reviewDir)) return false;
  await atomicWriteJson(path.join(reviewDir, DRAFT_MARK_FILE), { at: now(), why });
  return true;
}

/** Set the mark (idempotent) and record it in the review's events the first time. */
export async function markDraft(reviewDir: string, why: string): Promise<void> {
  await withLock(reviewDir, async () => {
    if (!(await exists(p.review(reviewDir)))) return;
    if (!(await markDraftLocked(reviewDir, why))) return;
    const r = Review.parse(await readJson(p.review(reviewDir)));
    await appendEventLocked(reviewDir, { type: "review.draft_marked", review: r.id, actor: "system", data: { why } });
  });
}

/** BL-164: an event of the final requests of a draft (requested, delivered, cancelled) in the draft's review. */
export async function appendDraftEvent(reviewDir: string, type: "review.final_requested" | "review.final_delivered" | "review.final_request_cancelled", actor: Actor, data: Record<string, unknown>): Promise<void> {
  await withLock(reviewDir, async () => {
    const r = Review.parse(await readJson(p.review(reviewDir)));
    await appendEventLocked(reviewDir, { type, review: r.id, actor, data });
  });
}

/**
 * BL-074: re-point `nextVideo` at `target` (the file the chain resolver found after the producer moved it, e.g. into
 * `entregas/<piece>/anteriores/`). Only when the stored value is still `expectedRel` (a concurrent change wins); records
 * `review.link_repaired`. Returns the review (unchanged when someone else already changed it).
 */
export async function repairNextVideo(reviewDir: string, expectedRel: string | null, target: string, actor: Actor = "system"): Promise<Review> {
  return withLock(reviewDir, async () => {
    const r = Review.parse(await readJson(p.review(reviewDir)));
    if ((r.nextVideo ?? null) !== expectedRel) return r;
    const to = relToReview(await fs.realpath(reviewDir), target);
    if (to === r.nextVideo) return r;
    await atomicWriteJson(p.review(reviewDir), { ...r, nextVideo: to, updatedAt: now() });
    await appendEventLocked(reviewDir, { type: "review.link_repaired", review: r.id, actor, data: { field: "nextVideo", from: expectedRel, to } });
    return { ...r, nextVideo: to };
  });
}

/** Merge late-discovered video metadata (e.g. reported by the UI) without overwriting known values. */
export async function updateVideoInfo(reviewDir: string, info: Partial<Omit<VideoInfo, "file">>): Promise<Review> {
  return withLock(reviewDir, async () => {
    const r = Review.parse(await readJson(p.review(reviewDir)));
    const video = { ...r.video };
    for (const [k, v] of Object.entries(info)) if (v != null && (video as any)[k] == null) (video as any)[k] = v;
    const next = { ...r, video, updatedAt: now() };
    await atomicWriteJson(p.review(reviewDir), next);
    return next;
  });
}

// ---------------------------------------------------------------- comments ----

export class StoreError extends Error {
  constructor(public code: "not_found" | "conflict" | "invalid", message: string) {
    super(message);
  }
}

export async function listComments(reviewDir: string, opts: { includeDeleted?: boolean } = {}): Promise<Comment[]> {
  let files: string[];
  try {
    files = await fs.readdir(p.comments(reviewDir));
  } catch {
    return [];
  }
  const out: Comment[] = [];
  for (const f of files.filter((f) => /^c-\d+\.json$/.test(f)).sort()) {
    try {
      const c = Comment.parse(await readJson(path.join(p.comments(reviewDir), f)));
      if (opts.includeDeleted || c.human.status !== "deleted") out.push(c);
    } catch {
      /* skip unreadable / half-migrated file */
    }
  }
  // general comments (scope "video", BL-080) go first; comments anchored only to the script (no time) go last
  const key = (c: Comment) => (c.anchor.scope === "video" ? Number.NEGATIVE_INFINITY : c.anchor.time?.start ?? Number.POSITIVE_INFINITY);
  return out.sort((a, b) => key(a) - key(b) || a.id.localeCompare(b.id));
}

/**
 * BL-171: comments as they are told (UI, API, CLI, MCP, export): `anchor.source.time` is worked out again from the
 * review's frozen cuts, because a stored one may have ignored the speed. Nothing is written.
 */
export async function withSourceTimes<T extends Comment>(reviewDir: string, comments: T[]): Promise<T[]> {
  if (!comments.some((c) => c.anchor.source && c.anchor.time)) return comments;
  const timeline = await readTimeline(reviewDir).catch(() => null);
  return comments.map((c) => {
    // a lost one keeps naming the moment of the older version it was about
    if (!c.anchor.source || !c.anchor.time || c.carriedFrom?.remap?.status === "lost") return c;
    const now = sourceAt(timeline, c.anchor.time.start);
    return now && now.name === c.anchor.source.name ? { ...c, anchor: { ...c.anchor, source: now } } : c;
  });
}

export async function readComment(reviewDir: string, id: string): Promise<Comment> {
  const f = p.comment(reviewDir, id);
  if (!(await exists(f))) throw new StoreError("not_found", `comment ${id} not found`);
  return Comment.parse(await readJson(f));
}

async function nextCommentIdLocked(reviewDir: string): Promise<string> {
  let max = 0;
  try {
    for (const f of await fs.readdir(p.comments(reviewDir))) {
      const m = /^c-(\d+)\.json$/.exec(f);
      if (m) max = Math.max(max, parseInt(m[1], 10));
    }
  } catch {
    /* none yet */
  }
  return `c-${String(max + 1).padStart(4, "0")}`;
}

function assertReviewing(r: Review) {
  if (r.state !== "reviewing") {
    throw new StoreError("conflict", `review is '${r.state}': reopen it to add or edit comments`);
  }
}

/**
 * Create a human comment. Order: snapshot -> comment -> event.
 * `snapshot` is JPEG bytes (region already drawn by the client).
 */
export async function createComment(reviewDir: string, input: NewComment, opts: { snapshot?: Buffer | null } = {}): Promise<Comment> {
  const parsed = NewComment.parse(input);
  return withLock(reviewDir, async () => {
    const r = Review.parse(await readJson(p.review(reviewDir)));
    assertReviewing(r);
    const id = await nextCommentIdLocked(reviewDir);
    let snapshot: string | null = null;
    if (opts.snapshot && opts.snapshot.length) {
      await atomicWrite(p.snapshot(reviewDir, id), opts.snapshot);
      snapshot = `snapshots/${id}.jpg`;
    }
    const t = now();
    const c: Comment = Comment.parse({
      schemaVersion: SCHEMA_VERSION,
      id,
      createdAt: t,
      updatedAt: t,
      anchor: normalizeAnchor(parsed.anchor),
      category: parsed.category,
      action: parsed.action ?? null,
      priority: parsed.priority,
      body: parsed.body,
      snapshot,
      human: { status: "open", revision: 1 },
      agent: { status: "pending", plan: null, reply: null, appliedIn: null, seenRevision: null, updatedAt: null },
      thread: [],
      carriedFrom: null,
      // EP-004 (BL-058): written only when there is one, so video comments stay exactly as before
      ...(parsed.request != null ? { request: parsed.request } : {}),
    });
    await atomicWriteJson(p.comment(reviewDir, id), c);
    await appendEventLocked(reviewDir, {
      type: "comment.created",
      review: r.id,
      actor: "human",
      commentId: id,
      data: eventSummary(c),
    });
    return c;
  });
}

/** Everything an agent needs to act on a single notification. */
export function eventSummary(c: Comment): Record<string, unknown> {
  return {
    /** "video" for a general comment about the whole video (BL-080: no time, no target), otherwise null */
    scope: c.anchor.scope ?? null,
    time: c.anchor.time,
    region: c.anchor.region ?? null,
    entity: c.anchor.entity ?? null,
    source: c.anchor.source ?? null,
    transcript: c.anchor.transcript ?? null,
    target: c.anchor.target ?? null,
    category: c.category,
    action: c.action ?? null,
    priority: c.priority,
    body: c.body,
    snapshot: c.snapshot ?? null,
    revision: c.human.revision,
    /** EP-004: what the reviewer asks for (`{kind: "variants", count, basedOn?}`), null when nothing */
    request: c.request ?? null,
  };
}

function normalizeAnchor<T extends { time?: { start: number; end?: number | null } }>(a: T): T {
  if (!a.time) return a;
  const { start, end } = a.time;
  if (end != null && end < start) return { ...a, time: { start: end, end: start } };
  if (end != null && end === start) return { ...a, time: { start, end: null } };
  return { ...a, time: { start, end: end ?? null } };
}

const CONTENT_FIELDS = ["anchor", "category", "action", "priority", "body", "request"] as const;

/** Human edits content fields (body/anchor/category/action/priority). Bumps human.revision. */
export async function updateCommentHuman(reviewDir: string, id: string, patch: CommentPatch): Promise<Comment> {
  const parsed = CommentPatch.parse(patch);
  return withLock(reviewDir, async () => {
    const r = Review.parse(await readJson(p.review(reviewDir)));
    assertReviewing(r);
    const c = await readComment(reviewDir, id);
    if (c.openedBy === "agent") throw new StoreError("conflict", `comment ${id} was opened by the agent: reply in its thread instead of editing it`);
    // `request` absent and `request: null` are the same "no request"
    const changed = CONTENT_FIELDS.filter(
      (k) => parsed[k] !== undefined && JSON.stringify(parsed[k]) !== JSON.stringify((c as any)[k] ?? (k === "request" ? null : undefined)),
    );
    if (!changed.length) return c;
    const next: Comment = Comment.parse({
      ...c,
      ...Object.fromEntries(changed.map((k) => [k, k === "anchor" ? normalizeAnchor(parsed.anchor!) : parsed[k]])),
      human: { ...c.human, revision: c.human.revision + 1 },
      updatedAt: now(),
    });
    await atomicWriteJson(p.comment(reviewDir, id), next);
    await appendEventLocked(reviewDir, {
      type: "comment.updated", review: r.id, actor: "human", commentId: id,
      data: { fields: changed, ...eventSummary(next) },
    });
    return next;
  });
}

/** Replace a comment's snapshot (e.g. after the human re-draws the region). */
export async function setSnapshot(reviewDir: string, id: string, jpeg: Buffer): Promise<Comment> {
  return withLock(reviewDir, async () => {
    const c = await readComment(reviewDir, id);
    await atomicWrite(p.snapshot(reviewDir, id), jpeg);
    const next = { ...c, snapshot: `snapshots/${id}.jpg`, updatedAt: now() };
    await atomicWriteJson(p.comment(reviewDir, id), next);
    return next;
  });
}

/** Human status: verified | reopened | resolved_by_human | deleted (soft) | open. */
export async function setHumanStatus(reviewDir: string, id: string, status: HumanStatus): Promise<Comment> {
  return withLock(reviewDir, async () => {
    const r = Review.parse(await readJson(p.review(reviewDir)));
    const c = await readComment(reviewDir, id);
    if (c.human.status === status) return c;
    if (status === "deleted") assertReviewing(r);
    let agent = c.agent;
    if (status === "reopened" && ["applied", "prepared", "declined"].includes(agent.status)) {
      // the fix was rejected: it is pending work for the agent again (plan/reply stay as context)
      agent = { ...agent, status: "pending", seenRevision: null, updatedAt: now() };
    }
    const next: Comment = { ...c, agent, human: { ...c.human, status }, updatedAt: now() };
    await atomicWriteJson(p.comment(reviewDir, id), next);
    await appendEventLocked(reviewDir, {
      type: status === "deleted" ? "comment.deleted" : "comment.human_status",
      review: r.id, actor: "human", commentId: id, data: { status, body: c.body, time: c.anchor.time, agentStatus: next.agent.status },
    });
    return next;
  });
}

/**
 * Agent updates its own fields. Allowed in any review state.
 * `proposal` (BL-041) is validated against the review's frozen producer script (see `resolveProposal`); writing a
 * different proposal bumps its `revision` (so an earlier acceptance no longer matches), the same one is a no-op for it,
 * and null removes it. The frozen script itself is never touched.
 */
export async function updateCommentAgent(reviewDir: string, id: string, patch: AgentPatch): Promise<Comment> {
  const parsed = AgentPatch.parse(patch);
  return withLock(reviewDir, async () => {
    const r = Review.parse(await readJson(p.review(reviewDir)));
    const c = await readComment(reviewDir, id);
    if (parsed.seenMessages !== undefined && parsed.seenMessages > c.thread.length)
      throw new StoreError("invalid", `the thread of ${id} has ${c.thread.length} message${c.thread.length === 1 ? "" : "s"}, so ${parsed.seenMessages} cannot have been read; nothing was changed`);
    const agent = { ...c.agent };
    const { proposal: proposalInput, ...fields } = parsed;
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) (agent as any)[k] = v;
    let proposalChanged = false;
    if (proposalInput === null) {
      proposalChanged = c.agent.proposal != null;
      agent.proposal = null;
    } else if (proposalInput !== undefined) {
      if (c.human.status === "deleted") throw new StoreError("conflict", `comment ${id} was deleted by the reviewer`);
      const script = r.script ? await readScript(reviewDir) : null;
      if (!script) throw new StoreError("invalid", "this review has no frozen script from the producer, so there is nothing to propose a change to");
      const res = resolveProposal(script, proposalInput);
      if (!res.ok) throw new StoreError("invalid", `invalid proposal: ${res.error}`);
      const prev = c.agent.proposal;
      const same = prev && prev.before === proposalInput.before && prev.after === proposalInput.after && sameJson(prev.target, res.target);
      if (!same) {
        const revision = Math.max(prev?.revision ?? 0, c.human.acceptedProposal?.revision ?? 0) + 1;
        agent.proposal = { revision, target: res.target, before: proposalInput.before, after: proposalInput.after, at: now() };
        proposalChanged = true;
      }
    }
    const given = (await readDelivered(reviewDir))[id];
    // acting on a comment implies the agent has seen its current revision, unless told otherwise or the last one it was given is older
    if (parsed.status && parsed.seenRevision === undefined && parsed.status !== "pending") {
      agent.seenRevision = given?.revision ? Math.min(Math.max(given.revision, c.agent.seenRevision ?? 0), c.human.revision) : c.human.revision;
    }
    // the status covers the messages that the agent has read, not the ones that arrived while it worked; a note alone covers nothing
    const covered = coveredMessages(c);
    agent.seenMessages = parsed.seenMessages ?? Math.min(parsed.status ? Math.max(covered, given?.messages ?? 0) : covered, c.thread.length);
    agent.updatedAt = now();
    const next: Comment = Comment.parse({ ...c, agent, updatedAt: agent.updatedAt });
    await atomicWriteJson(p.comment(reviewDir, id), next);
    await appendEventLocked(reviewDir, {
      type: "comment.agent_status", review: r.id, actor: "agent", commentId: id,
      data: {
        status: agent.status, plan: agent.plan ?? null, reply: agent.reply ?? null, appliedIn: agent.appliedIn ?? null,
        proposal: agent.proposal ?? null, ...(proposalChanged ? { proposalChanged: true } : {}),
      },
    });
    return next;
  });
}

/** Deep equality of plain JSON values, independent of key order. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null || typeof a !== "object" || typeof b !== "object") return (a ?? null) === (b ?? null);
  const ka = Object.keys(a).filter((k) => (a as any)[k] != null), kb = Object.keys(b).filter((k) => (b as any)[k] != null);
  return ka.length === kb.length && ka.every((k) => sameJson((a as any)[k], (b as any)[k]));
}

/** Review states in which the reviewer may accept a proposal: before the next version is delivered. */
const ACCEPT_STATES: readonly ReviewState[] = ["reviewing", "submitted", "processing"];

/**
 * The reviewer accepts the agent's proposal on a comment (BL-041): records `human.acceptedProposal = {revision, at}`
 * and emits `comment.proposal_accepted` (actor human) so the agent sees it by `watch`. `revision` must be the
 * current proposal's (409 otherwise: the agent rewrote it meanwhile). Idempotent. Does not bump `human.revision`
 * (the comment's content did not change) and never touches the frozen script: the change lands in the next version.
 */
export async function acceptProposal(reviewDir: string, id: string, revision: number): Promise<Comment> {
  return withLock(reviewDir, async () => {
    const r = Review.parse(await readJson(p.review(reviewDir)));
    const c = await readComment(reviewDir, id);
    if (!ACCEPT_STATES.includes(r.state)) {
      throw new StoreError("conflict", `review is '${r.state}': the next version is already delivered, proposals can no longer be accepted`);
    }
    if (c.human.status === "deleted") throw new StoreError("conflict", `comment ${id} was deleted`);
    const prop = c.agent.proposal;
    if (!prop) throw new StoreError("conflict", `comment ${id} has no proposal`);
    if (prop.revision !== revision) {
      throw new StoreError("conflict", `the proposal changed (now revision ${prop.revision}, you accepted ${revision}): read it again`);
    }
    if (c.human.acceptedProposal?.revision === revision) return c;
    const at = now();
    const next: Comment = Comment.parse({ ...c, human: { ...c.human, acceptedProposal: { revision, at } }, updatedAt: at });
    await atomicWriteJson(p.comment(reviewDir, id), next);
    await appendEventLocked(reviewDir, {
      type: "comment.proposal_accepted", review: r.id, actor: "human", commentId: id,
      data: { revision, target: prop.target, before: prop.before, after: prop.after, body: c.body, time: c.anchor.time },
    });
    return next;
  });
}

export interface ThreadMessageOptions {
  /** agent only (BL-073): the message is a question that waits for the human */
  asks?: boolean;
  /**
   * agent only (BL-089): files delivered with the message, ALREADY validated against the attachment root (see
   * `core/attachments.ts`, which every writer goes through). Here they are only checked for shape.
   */
  attachments?: Attachment[];
  /** human only (BL-089): the attachment the message is about; must be an attachment of an agent message of this thread */
  about?: { path: string } | null;
}

/** The thread message to append, after the per-author rules (BL-073, BL-089). */
function buildThreadMessage(c: Comment, author: "human" | "agent", text: string, at: string, opts: ThreadMessageOptions): ThreadMessage {
  const msg: ThreadMessage = { author, at, text };
  if (author === "agent") {
    msg.asks = opts.asks === true;
    if (opts.attachments?.length) msg.attachments = opts.attachments.map((a) => Attachment.parse(a));
  } else {
    if (opts.attachments?.length) throw new StoreError("invalid", "only the agent can attach files");
    if (opts.about) {
      const ref = AttachmentRef.parse({ path: opts.about.path });
      const found = c.thread.filter((m) => m.author === "agent").flatMap((m) => m.attachments ?? []).find((a) => a.path === ref.path);
      if (!found) throw new StoreError("invalid", "that file is not an attachment of this thread");
      msg.about = { path: found.path, ...(found.label ? { label: found.label } : {}) };
    }
  }
  return ThreadMessage.parse(msg);
}

/** What a `thread.message` event carries besides author and text. */
function threadEventData(m: ThreadMessage, message: number): Record<string, unknown> {
  return {
    message,
    author: m.author,
    text: m.text,
    ...(m.author === "agent" ? { asks: m.asks === true } : {}),
    ...(m.attachments?.length ? { attachments: m.attachments } : {}),
    ...(m.about ? { about: m.about } : {}),
  };
}

// ---- what the agent was given to read of each thread ----

const DELIVERED_FILE = ".delivered.json";
interface Given { messages: number; /** `human.revision`; 0: not known */ revision: number }
const readDelivered = async (reviewDir: string): Promise<Record<string, Given>> => {
  const data = await readJson(path.join(reviewDir, DELIVERED_FILE)).catch(() => null);
  const n = (v: unknown) => (Number.isInteger(v) ? (v as number) : 0);
  return Object.fromEntries(Object.entries((data ?? {}) as Record<string, Partial<Given> | null>).map(([id, g]) => [id, { messages: n(g?.messages), revision: n(g?.revision) }]));
};

/** What showing a comment in full gives to the agent. */
export const givenOf = (c: Comment) => ({ id: c.id, messages: c.thread.length, revision: c.human.revision });

/**
 * The agent was given these comments, at that revision and up to that message of the thread (CLI `show`, `list --json`, `export`…; MCP):
 * a status set later covers that (`agent.seenRevision`, `agent.seenMessages`). Never throws: a message that is not noted is not covered, and stays open.
 */
export async function noteDelivered(reviewDir: string, comments: readonly ({ id: string } & Partial<Given>)[]): Promise<void> {
  const join = (known: Record<string, Given>) => {
    let news = false;
    for (const { id, messages = 0, revision = 0 } of comments) {
      const was = known[id] ?? { messages: 0, revision: 0 };
      if (messages <= was.messages && revision <= was.revision) continue;
      known[id] = { messages: Math.max(messages, was.messages), revision: Math.max(revision, was.revision) };
      news = true;
    }
    return news;
  };
  try {
    if (!join(await readDelivered(reviewDir))) return;
    await withLock(reviewDir, async () => {
      const known = await readDelivered(reviewDir);
      if (join(known)) await atomicWriteJson(path.join(reviewDir, DELIVERED_FILE), known);
    });
  } catch {
    // read only, or busy
  }
}

/** The same for what arrived as events: each text with its revision, and messages up to the first one of the human that was not among them. */
export async function noteDeliveredEvents(reviewDir: string, events: readonly Event[]): Promise<void> {
  await noteDelivered(reviewDir, events.flatMap((e) =>
    e.commentId && ["comment.created", "comment.updated", "comment.carried"].includes(e.type) && Number.isInteger(e.data?.revision) ? [{ id: e.commentId, revision: e.data!.revision as number }] : []));
  const ids = new Set(events.filter((e) => e.type === "thread.message" && e.actor === "human" && e.commentId).map((e) => e.commentId!));
  if (!ids.size) return;
  const known = await readDelivered(reviewDir);
  const threads = await Promise.all([...ids].map(async (id) => {
    const c = await readComment(reviewDir, id).catch(() => null);
    const given = new Set(events.filter((e) => e.type === "thread.message" && e.commentId === id).map((e) => e.data?.message));
    let messages = Math.max(known[id]?.messages ?? 0, c?.agent.seenMessages ?? 0);
    while (c && messages < c.thread.length && (c.thread[messages].author === "agent" || given.has(messages + 1))) messages++;
    return { id, messages };
  }));
  await noteDelivered(reviewDir, threads);
}

/**
 * Append a thread message (human or agent). Allowed in any review state. An agent message is informative unless
 * `opts.asks` is true (BL-073: only questions wait for the human); human messages never carry `asks`. What the human writes
 * in a message that the agent opened puts it back to `pending`, so that `applied` afterwards means that it was done. An agent message
 * may carry `attachments` and a human one may point `about` one of them (BL-089).
 */
export async function addThreadMessage(
  reviewDir: string, id: string, author: "human" | "agent", text: string, opts: ThreadMessageOptions = {},
): Promise<Comment> {
  if (!text.trim()) throw new StoreError("invalid", "empty message");
  return withLock(reviewDir, async () => {
    const r = Review.parse(await readJson(p.review(reviewDir)));
    const c = await readComment(reviewDir, id);
    const at = now();
    const msg = buildThreadMessage(c, author, text, at, opts);
    const agent = author === "human" && c.openedBy === "agent" ? { ...c.agent, status: "pending" } : c.agent;
    const next: Comment = Comment.parse({ ...c, agent, thread: [...c.thread, msg], updatedAt: at });
    await atomicWriteJson(p.comment(reviewDir, id), next);
    await appendEventLocked(reviewDir, {
      type: "thread.message", review: r.id, actor: author, commentId: id, data: threadEventData(msg, next.thread.length),
    });
    return next;
  });
}

/**
 * BL-089: the agent opens a message of its own at review level, when it delivers something with no comment to answer
 * (`frameback reply --general`). It is a general comment (`anchor.scope: "video"`) with `openedBy: "agent"`, whose
 * `body` repeats the message (older readers show it) and whose thread starts with the agent message (with its
 * attachments and `asks`). Allowed in any review state. Agent status `applied`: nothing is pending for the agent until
 * the human answers. One event: `thread.message` (actor agent) with `opened: true` and the comment summary.
 */
export async function openAgentComment(reviewDir: string, text: string, opts: Omit<ThreadMessageOptions, "about"> = {}): Promise<Comment> {
  if (!text.trim()) throw new StoreError("invalid", "empty message");
  return withLock(reviewDir, async () => {
    const r = Review.parse(await readJson(p.review(reviewDir)));
    const id = await nextCommentIdLocked(reviewDir);
    const t = now();
    const draft = { thread: [] } as unknown as Comment;
    const msg = buildThreadMessage(draft, "agent", text, t, opts);
    const c: Comment = Comment.parse({
      schemaVersion: SCHEMA_VERSION,
      id,
      createdAt: t,
      updatedAt: t,
      anchor: { scope: "video" },
      category: "other",
      action: null,
      priority: "should",
      body: text,
      snapshot: null,
      human: { status: "open", revision: 1 },
      agent: { status: "applied", plan: null, reply: null, appliedIn: null, seenRevision: 1, updatedAt: t },
      thread: [msg],
      carriedFrom: null,
      openedBy: "agent",
    });
    await fs.mkdir(p.comments(reviewDir), { recursive: true });
    await atomicWriteJson(p.comment(reviewDir, id), c);
    await appendEventLocked(reviewDir, {
      type: "thread.message", review: r.id, actor: "agent", commentId: id,
      data: { ...threadEventData(msg, 1), opened: true, scope: "video" },
    });
    return c;
  });
}

/**
 * The agent asked something the human has not answered yet (BL-073). The last message is not the human's and either
 * the agent is in `needs_info` or its last message is an explicit question (`asks: true`). Legacy agent messages
 * without `asks` only count through `needs_info`, so an informative reply never blocks a round.
 */
export const isUnansweredQuestion = awaitsAnswer;

export { isStale };

// ------------------------------------------------------------------- carry ----

/**
 * Copy comments from a previous version's review into a new one for verification.
 * Copies non-deleted comments that are not verified/resolved; keeps agent fields as they were (no rework is triggered),
 * sets human.status = "open", carriedFrom = {review, id}, and emits `comment.carried` (actor system).
 * Anchors are remapped through source time using both reviews' frozen timelines (see remap.ts); without source
 * info the times are kept as-is (method "identity"). Anchors with a script `target` are carried by target when the new
 * review has a (non-stale) frozen script (method "target"). Skips comments already carried.
 */
export async function carryComments(fromReviewDir: string, toReviewDir: string, opts: { keepState?: boolean } = {}): Promise<Comment[]> {
  if (path.resolve(fromReviewDir) === path.resolve(toReviewDir)) {
    throw new StoreError("invalid", "cannot carry a review into itself");
  }
  const from = await readReview(fromReviewDir);
  // comments the reviewer already closed (verified / resolved) are not verification work any more
  // agent-opened messages (BL-089) are a conversation about that version, not feedback to verify: never carried
  // BL-164 `keepState` (the full-quality render of a draft: the same montage): every comment, in the state it had
  const src = (await listComments(fromReviewDir)).filter(
    (c) => c.openedBy !== "agent" && (opts.keepState ? c.human.status !== "deleted" : c.human.status !== "verified" && c.human.status !== "resolved_by_human"),
  );
  return withLock(toReviewDir, async () => {
    const to = Review.parse(await readJson(p.review(toReviewDir)));
    const already = new Set(
      (await listCommentsUnlocked(toReviewDir)).filter((c) => c.carriedFrom).map((c) => `${c.carriedFrom!.review}/${c.carriedFrom!.id}`),
    );
    const out: Comment[] = [];
    const oldTl = await readTimeline(fromReviewDir);
    const newTl = await readTimeline(toReviewDir);
    // a stale script does not describe this video: its ranges would misplace comments, so carry by time instead
    const newScript = to.script?.status === "stale" ? null : await readScript(toReviewDir);
    for (const c of src) {
      if (already.has(`${from.id}/${c.id}`)) continue;
      const id = await nextCommentIdLocked(toReviewDir);
      let snapshot: string | null = null;
      if (c.snapshot) {
        try {
          await atomicWrite(p.snapshot(toReviewDir, id), await fs.readFile(fromReview(fromReviewDir, c.snapshot)));
          snapshot = `snapshots/${id}.jpg`;
        } catch {
          /* snapshot missing: carry without it */
        }
      }
      const t = now();
      const remapped = remapAnchor(oldTl, newTl, c.anchor, to.video.fps, newScript);
      const { from: oldTime, remap } = remapped;
      const anchor = flagMissingVariant(remapped.anchor, to.subject);
      const nc: Comment = Comment.parse({
        ...c,
        anchor,
        id,
        createdAt: t,
        updatedAt: t,
        snapshot,
        human: opts.keepState ? c.human : { status: "open", revision: c.human.revision },
        carriedFrom: { review: from.id, id: c.id, time: oldTime, remap },
      });
      await atomicWriteJson(p.comment(toReviewDir, id), nc);
      await appendEventLocked(toReviewDir, {
        type: "comment.carried", review: to.id, actor: "system", commentId: id,
        data: { from: { review: from.id, id: c.id, time: oldTime }, agentStatus: c.agent.status, remap, ...eventSummary(nc) },
      });
      out.push(nc);
    }
    if (!to.previous) {
      await atomicWriteJson(p.review(toReviewDir), { ...to, previous: from.id, updatedAt: now() });
    }
    return out;
  });
}

/**
 * EP-004 (BL-058): an `image` target carried into the next version of the set points at a variant that may no longer
 * exist there (`missing: true`, as for a script object that is gone); one that exists again loses the flag.
 */
function flagMissingVariant(anchor: Comment["anchor"], subject: ReviewSubject | undefined): Comment["anchor"] {
  const t = anchor.target;
  if (!t || t.kind !== "image" || subject?.kind !== "image-set") return anchor;
  const there = subject.variants.some((v) => v.id === t.variant) && t.id === subject.artifact;
  if (there === !t.missing) return anchor;
  const target = { ...t };
  if (there) delete target.missing;
  else target.missing = true;
  return { ...anchor, target };
}

// ------------------------------------------------------- asset reviews (EP-004) --

/**
 * BL-137 (PROTOCOL §10.12): this version of the post text was written by the owner in Frameback, starting from `from`.
 * A file of its own in the review dir: the text to publish stays clean and an older Frameback, which rewrites
 * review.json without the keys it does not know, cannot lose it. It also keeps the `sha256` of that text: a mark left by a
 * save that was cut, or whose file somebody replaced, says nothing about the file that is there.
 */
export const OWNER_EDIT_FILE = ".owner-edit.json";

/** The mark, or null (missing, not a regular file, too big, invalid). Never follows a symlink. */
export async function readOwnerEdit(reviewDir: string): Promise<OwnerEdit | null> {
  const f = path.join(reviewDir, OWNER_EDIT_FILE);
  try {
    const st = await fs.lstat(f);
    if (!st.isFile() || st.size > 4096) return null;
    const m = (await readJson(f)) as OwnerEdit & { sha256?: unknown };
    const text = path.join(reviewDir, "..", "..", `${path.basename(reviewDir)}.md`);
    const ts = await fs.lstat(text);
    if (!ts.isFile() || ts.size > POST_LIMITS.maxBytes || createHash("sha256").update(await fs.readFile(text)).digest("hex") !== m?.sha256) return null;
    return m.by === "owner" && typeof m.from === "string" && typeof m.at === "string" ? { by: "owner", from: m.from, at: m.at } : null;
  } catch {
    return null;
  }
}

/**
 * BL-058: create the manifest of a publishing asset review built by the server (`subject` image-set | post, PROTOCOL
 * §10.2). Emits `review.opened` (data: the primary file and the subject kind). An existing review is returned as is.
 */
export async function createAssetReview(reviewDir: string, review: Review): Promise<{ review: Review; created: boolean }> {
  return withLock(reviewDir, async () => {
    if (await exists(p.review(reviewDir))) {
      const held = Review.parse(await readJson(p.review(reviewDir)));
      await assertNotSharedWithRound(reviewDir, held, fromReview(reviewDir, review.video.file));
      return { review: held, created: false };
    }
    const parsed = Review.parse(review);
    await fs.mkdir(p.comments(reviewDir), { recursive: true });
    await atomicWriteJson(p.review(reviewDir), parsed);
    const edited = await readOwnerEdit(reviewDir);
    await appendEventLocked(reviewDir, {
      type: "review.opened",
      review: parsed.id,
      actor: "system",
      data: { video: parsed.video.file, subject: parsed.subject?.kind ?? "video", ...(edited ? { edited } : {}) },
    });
    return { review: parsed, created: true };
  });
}

/**
 * BL-058: replace the subject of an asset review (variants that appeared, files that were missing and now exist, or —
 * with `adopted` — files that changed and were re-adopted by `open --force`, recorded as `review.video_adopted`).
 * `video` mirrors the new primary file. Nothing is written when nothing changes.
 */
export async function updateAssetSubject(
  reviewDir: string,
  update: (r: Review) => { subject: ReviewSubject; video: VideoInfo; adopted?: unknown[] } | null,
  actor: Actor = "human",
): Promise<Review> {
  return withLock(reviewDir, async () => {
    const r = Review.parse(await readJson(p.review(reviewDir)));
    const u = update(r);
    if (!u || (JSON.stringify(u.subject) === JSON.stringify(r.subject) && JSON.stringify(u.video) === JSON.stringify(r.video))) return r;
    const next = Review.parse({ ...r, subject: u.subject, video: u.video, updatedAt: now() });
    await atomicWriteJson(p.review(reviewDir), next);
    if (u.adopted?.length) {
      await appendEventLocked(reviewDir, { type: "review.video_adopted", review: r.id, actor, data: { files: u.adopted } });
    }
    return next;
  });
}

/**
 * BL-058 (PROTOCOL §10.5): the reviewer chooses (or, with null, clears) the variant of an image-set review. Allowed in
 * every review state (choosing is not editing the round); the same variant again writes nothing. Emits `choice.set`
 * (actor human, data `{variant, previous}`). The caller validates the variant (`validateChoice`); checked again here.
 */
export async function setChoice(reviewDir: string, variant: string | null): Promise<Review> {
  return withLock(reviewDir, async () => {
    const r = Review.parse(await readJson(p.review(reviewDir)));
    if (r.subject?.kind !== "image-set") throw new StoreError("invalid", "only an image-set review has variants to choose from");
    if (variant !== null && !r.subject.variants.some((v) => v.id === variant)) throw new StoreError("invalid", `variant "${variant}" does not exist in this review`);
    const previous = r.choice?.variant ?? null;
    if (previous === variant) return r;
    const t = now();
    const next = Review.parse({ ...r, choice: variant === null ? null : { variant, at: t }, updatedAt: t });
    await atomicWriteJson(p.review(reviewDir), next);
    await appendEventLocked(reviewDir, { type: "choice.set", review: r.id, actor: "human", data: { variant, previous } });
    return next;
  });
}

async function listCommentsUnlocked(reviewDir: string) {
  return listComments(reviewDir, { includeDeleted: true });
}
