/** The set of reviews a running server is willing to serve. Nothing outside it is ever readable over HTTP. */
import path from "node:path";
import { fromReview, locateMovedReview, reviewDirForVideo, reviewExists, reviewableAssetName } from "../core/index.js";
import { assertVideoFile, prepareReview, realPathSync, type PrepareOptions, type PreparedReview } from "./prepare.js";
import { prepareAssetReview } from "./assets.js";

export interface RegistryEntry {
  rid: string;
  /** the reviewed video; for a publishing asset review (EP-004) the primary file of its subject (review.video.file) */
  videoPath: string;
  reviewDir: string;
}

export class Registry {
  private readonly entries = new Map<string, RegistryEntry>();
  /** registrations run one at a time so rid allocation and review creation never interleave */
  private queue: Promise<unknown> = Promise.resolve();

  get(rid: string): RegistryEntry | undefined {
    return this.entries.get(rid);
  }

  byVideo(videoPath: string): RegistryEntry | undefined {
    // compare real paths: the same file reached through a symlink (or /var vs /private/var) is one review
    const abs = realPathSync(videoPath);
    // EP-004: every variant of one artifact + version is one asset review (compare review dirs)
    if (reviewableAssetName(path.basename(abs))) {
      const dir = reviewDirForVideo(abs);
      return [...this.entries.values()].find((e) => reviewDirForVideo(realPathSync(e.videoPath)) === dir);
    }
    return [...this.entries.values()].find((e) => realPathSync(e.videoPath) === abs);
  }

  list(): RegistryEntry[] {
    return [...this.entries.values()];
  }

  /**
   * Re-point entries whose video moved (adopt apply / undo, BL-053): `moved(videoPath)` returns the new path or null.
   * The rid stays, so open tabs keep working. Returns how many entries changed.
   */
  relocate(moved: (videoPath: string) => string | null): number {
    let n = 0;
    for (const e of this.entries.values()) {
      const to = moved(e.videoPath);
      if (!to || to === e.videoPath) continue;
      e.videoPath = to;
      e.reviewDir = reviewDirForVideo(to);
      n++;
    }
    return n;
  }

  /**
   * BL-094: an entry whose review dir vanished because the video was archived after it was registered gets re-pointed
   * to where its video and review live now (found by name and id). The rid stays. No-op when the review dir is there.
   */
  async refresh(entry: RegistryEntry): Promise<RegistryEntry> {
    if (await reviewExists(entry.reviewDir)) return entry;
    const moved = await locateMovedReview(entry.videoPath, entry.reviewDir);
    if (moved) {
      entry.videoPath = moved.video;
      entry.reviewDir = moved.reviewDir;
    }
    return entry;
  }

  /** Register (and open/create the review of) a video. Idempotent per video path. */
  register(videoPath: string, opts: PrepareOptions = {}): Promise<{ entry: RegistryEntry; prepared: PreparedReview }> {
    const run = this.queue.then(() => this.registerNow(videoPath, opts));
    this.queue = run.catch(() => undefined);
    // BL-105: the server may react once a review is open (outside the queue; its failures never fail the register)
    return run.then(async (r) => {
      await this.afterRegister?.(r.entry).catch(() => undefined);
      return r;
    });
  }

  /** EP-009: the review of a file that was moved to the Trash to free space. Nothing is created or read from the file. */
  registerFreed(videoPath: string, reviewDir: string): Promise<RegistryEntry> {
    const run = this.queue.then(() => {
      const known = this.list().find((e) => e.reviewDir === reviewDir);
      if (known) return known;
      const stem = path.basename(reviewDir);
      let rid = stem;
      for (let n = 2; this.entries.has(rid); n++) rid = `${stem}-${n}`;
      const entry: RegistryEntry = { rid, videoPath, reviewDir };
      this.entries.set(rid, entry);
      return entry;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** BL-105: called after every `register` (set by the app: posts a queued cover change on the piece's video review). */
  afterRegister?: (entry: RegistryEntry) => Promise<void>;

  private async registerNow(videoPath: string, opts: PrepareOptions) {
    if (reviewableAssetName(path.basename(videoPath))) return this.registerAsset(videoPath, opts);
    const video = await assertVideoFile(videoPath);
    const prepared = await prepareReview(video, opts);
    const known = this.byVideo(video);
    if (known) return { entry: known, prepared };
    const stem = path.basename(video, path.extname(video));
    let rid = stem;
    for (let n = 2; this.entries.has(rid); n++) rid = `${stem}-${n}`;
    const entry: RegistryEntry = { rid, videoPath: video, reviewDir: reviewDirForVideo(video) };
    this.entries.set(rid, entry);
    return { entry, prepared };
  }

  /**
   * BL-169 C1: a round folder (`<piece>_vNN.round`) as a version; `open` creates or refreshes its review. It runs in
   * the same queue as the videos, so the check for a shared review folder (openReview) and the entry never interleave.
   */
  registerRound(dirAbs: string, open: () => Promise<unknown>): Promise<RegistryEntry> {
    const run = this.queue.then(async () => {
      await open();
      const known = this.byVideo(dirAbs);
      if (known) return known;
      const stem = path.basename(dirAbs, path.extname(dirAbs));
      let rid = stem;
      for (let n = 2; this.entries.has(rid); n++) rid = `${stem}-${n}`;
      const entry: RegistryEntry = { rid, videoPath: dirAbs, reviewDir: reviewDirForVideo(dirAbs) };
      this.entries.set(rid, entry);
      return entry;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** EP-004 (BL-058): a cover/thumb image or post text opens the review of its artifact + version; rid = that review's id. */
  private async registerAsset(file: string, opts: PrepareOptions) {
    const prepared = await prepareAssetReview(file, opts);
    const primary = fromReview(prepared.dir, prepared.review.video.file);
    const known = this.byVideo(path.resolve(file));
    if (known) return { entry: known, prepared };
    const stem = path.basename(prepared.dir);
    let rid = stem;
    for (let n = 2; this.entries.has(rid); n++) rid = `${stem}-${n}`;
    // the primary file of the subject when it lives next to the review; else the file that was opened
    const videoPath = reviewDirForVideo(primary) === prepared.dir ? primary : path.resolve(file);
    const entry: RegistryEntry = { rid, videoPath, reviewDir: prepared.dir };
    this.entries.set(rid, entry);
    return { entry, prepared };
  }
}
