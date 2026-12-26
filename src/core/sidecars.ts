/**
 * Late or changed sidecars (BL-119, PROTOCOL §8.10).
 *
 * A review freezes the timeline and script sidecars it finds when it is created. A producer that writes them later (or
 * rewrites them) leaves the review with no transcript, or an outdated one. `sidecarsStatus` compares the sidecars next
 * to the video with what the review froze; `reloadSidecars` re-freezes the new ones and re-anchors the comments that
 * point into the script or the transcript (`reanchorTarget`), reporting the ones that could not be placed as detached.
 *
 * Only `<stem>.timeline.json` and `<stem>.script.json` next to the video are considered (the same auto-detected paths
 * as when the review is created); an explicit `--timeline`/`--script` file chosen elsewhere is never replaced.
 */
import { createHash } from "node:crypto";
import { createReadStream, promises as fs, type Stats } from "node:fs";
import path from "node:path";
import type { ReloadSidecarsResult, SidecarInfo, SidecarState, SidecarsStatus } from "./api.js";
import type { Anchor, Review, Script, ScriptTarget, Timeline } from "./schema.js";
import { deriveAutoScript, findTarget, sectionAt, timelineWords } from "./script.js";
import { resolveScript } from "./script-source.js";
import { completeTracks, resolveTimeline } from "./timeline.js";
import { fromReview, readReview, readTimeline, refreezeSidecars, refreezeTimelineDisplay, TIMELINE_DISPLAY_KEYS, TIMELINE_LEVEL, type ReanchorOutcome, type FrozenScript, type FrozenTimeline } from "./store.js";

const pending = (s: SidecarState) => s === "new" || s === "changed";

async function sha1File(file: string): Promise<string> {
  const h = createHash("sha1");
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
  return h.digest("hex");
}

async function regularFile(file: string): Promise<Stats | null> {
  const st = await fs.stat(file).catch(() => null);
  return st?.isFile() ? st : null;
}

interface Frozen { sourceFile?: string | null; sourceMtime?: string | null; sourceHash?: string | null; origin?: string; level?: number }

/** Compare one sidecar on disk with the reference the review froze. */
async function compare(reviewDir: string, file: string, frozen: Frozen | null | undefined, kind: "timeline" | "script"): Promise<SidecarInfo> {
  const name = path.basename(file);
  const st = await regularFile(file);
  if (!st) return { state: "none", file: name };
  const mtime = st.mtime.toISOString();
  if (!frozen) return { state: "new", file: name, mtime };
  const from = frozen.sourceFile ? path.resolve(fromReview(reviewDir, frozen.sourceFile)) : null;
  if (from !== path.resolve(file)) {
    // frozen from the EDL (the sidecar would have won at creation) or from nowhere: the sidecar is new; an explicit file
    // chosen elsewhere (--timeline / --script) is the owner's choice and is left alone
    return frozen.origin === "edl" || frozen.origin === "round" || from === null ? { state: "new", file: name, mtime } : { state: "none", file: name };
  }
  let same: boolean;
  if (frozen.sourceHash) same = frozen.sourceMtime === mtime || (await sha1File(file)) === frozen.sourceHash;
  else same = frozen.sourceMtime === mtime; // frozen before BL-119 (no hash): the mtime is all there is
  return { state: same ? "same" : "changed", file: name, mtime };
}

function sidecarPaths(reviewDir: string, review: Review) {
  const video = fromReview(reviewDir, review.video.file);
  const dir = path.dirname(video);
  const stem = path.basename(video, path.extname(video));
  return { video, timeline: path.join(dir, `${stem}.timeline.json`), script: path.join(dir, `${stem}.script.json`) };
}

// ------------------------------------------------------------------ display keys (BL-161) ----

/** JSON with sorted keys, so two copies written by different versions compare by content. */
function stable(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) =>
    x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x);
}

function withoutDisplay(tl: object): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...(tl as Record<string, unknown>) };
  for (const k of TIMELINE_DISPLAY_KEYS) delete rest[k];
  return rest;
}

/** Last sidecar looked at per review (mtime, size, frozen reference): a poll does not parse it again for nothing. */
const looked = new Map<string, string>();

/**
 * BL-161 (PROTOCOL §8.10): lanes, speaker names and colours move no comment, so they follow the review's own timeline
 * sidecar without "Load it": the display keys of the sidecar go into the frozen copy, and when nothing else differs the
 * sidecar is recorded as the frozen one (it then counts as `same`). Words, cuts and the script stay frozen until the
 * owner loads them. Only the sidecar the review was frozen from (`<stem>.timeline.json` next to the video). Returns
 * whether anything was written; never throws.
 */
export async function syncSidecarDisplay(reviewDir: string): Promise<boolean> {
  try {
    const review = await readReview(reviewDir);
    const ref = review.timeline;
    if (!ref || (review.subject && review.subject.kind !== "video")) return false;
    const paths = sidecarPaths(reviewDir, review);
    if (!ref.sourceFile || path.resolve(fromReview(reviewDir, ref.sourceFile)) !== path.resolve(paths.timeline)) return false;
    const st = await regularFile(paths.timeline);
    if (!st) return false;
    if (ref.sourceMtime === st.mtime.toISOString() && (ref.level ?? 1) >= TIMELINE_LEVEL) return false;
    const seen = `${st.mtime.toISOString()}\u0000${st.size}\u0000${stable(ref)}`;
    if (looked.get(reviewDir) === seen) return false;
    looked.set(reviewDir, seen);
    const tl = await resolveTimeline(paths.video, { timelinePath: paths.timeline, videoDuration: review.video.duration ?? null }).catch(() => null);
    if (!tl || tl.origin !== "sidecar") return false;
    const frozen = await readTimeline(reviewDir);
    const same = !!frozen && stable(withoutDisplay(frozen)) === stable(withoutDisplay(tl.timeline));
    const display = Object.fromEntries(TIMELINE_DISPLAY_KEYS.map((k) => [k, tl.timeline[k]]));
    const wrote = await refreezeTimelineDisplay(reviewDir, {
      expect: ref,
      display,
      source: same ? { sourceMtime: tl.sourceMtime ?? null, sourceHash: tl.sourceHash ?? null } : null,
    });
    if (wrote) looked.delete(reviewDir);
    return wrote;
  } catch {
    return false;
  }
}

export async function sidecarsStatus(reviewDir: string): Promise<SidecarsStatus> {
  await syncSidecarDisplay(reviewDir);
  const review = await readReview(reviewDir);
  if (review.subject && review.subject.kind !== "video") {
    return { timeline: { state: "none", file: "" }, script: { state: "none", file: "" }, available: false };
  }
  const paths = sidecarPaths(reviewDir, review);
  const [timeline, script] = await Promise.all([
    compare(reviewDir, paths.timeline, review.timeline, "timeline"),
    compare(reviewDir, paths.script, review.script, "script"),
  ]);
  return { timeline, script, available: pending(timeline.state) || pending(script.state) };
}

// ------------------------------------------------------------------ re-anchoring ----

/** Lowercase, letters and digits only, single spaces: how a quote is compared with the words it was taken from. */
export const normalizeWords = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The words of `timeline` whose center falls in [start, end] (±5 ms), joined. */
function wordsIn(timeline: Timeline | null, start: number, end: number): string {
  const out: string[] = [];
  for (const w of timelineWords(timeline)) {
    const c = (w.start + (w.end ?? w.start)) / 2;
    if (c >= start - 0.005 && c <= end + 0.005) out.push(w.label ?? "");
    else if (w.start > end + 1) break;
  }
  return out.join(" ");
}

/**
 * Re-anchor one comment after a re-freeze (the video itself did not change, so `anchor.time` stays). Returns null for an
 * anchor without a script target (nothing to check).
 * - `transcript`: the words spoken in `anchor.time` must still read as the quote; the target is re-pointed to the section
 *   that now holds that time (`moved` when the section id changed).
 * - `text`: the quote must still be in the same field of the same section (`moved` when its offsets changed).
 * - section, animation, decision, guideline, direction: the object must still exist.
 * Otherwise the target is kept with `missing: true` (detached): the comment and its time survive, and the UI says the
 * fragment is no longer in the script. A detached target that fits again loses the flag.
 */
export function reanchorTarget(anchor: Anchor, frozen: { timeline: Timeline | null; script: Script | null }): { anchor: Anchor; outcome: ReanchorOutcome } | null {
  const t = anchor.target;
  if (!t || t.kind === "image" || t.kind === "copy") return null;
  const auto = !frozen.script;
  const doc = frozen.script ?? deriveAutoScript(frozen.timeline);
  const detach = (): { anchor: Anchor; outcome: ReanchorOutcome } => ({ anchor: { ...anchor, target: { ...t, missing: true } }, outcome: "detached" });
  if (!doc) return detach();
  const fit = (patch: Partial<ScriptTarget>, moved: boolean) => {
    const target: ScriptTarget = { ...t, ...patch, scriptVersion: auto ? null : doc.version };
    delete target.missing;
    return { anchor: { ...anchor, target }, outcome: (moved || t.missing ? "moved" : "kept") as ReanchorOutcome };
  };

  if (t.kind === "transcript") {
    const span = anchor.time;
    if (!span || !t.quote) return detach();
    const spoken = normalizeWords(wordsIn(frozen.timeline, span.start, span.end ?? span.start));
    const quote = normalizeWords(t.quote);
    if (!quote || !spoken.includes(quote)) return detach();
    const sid = sectionAt(doc, span.start) ?? sectionAt(doc, span.end ?? span.start);
    if (!sid) return detach();
    return fit({ id: sid }, sid !== t.id);
  }

  const obj = findTarget(doc, t);
  if (!obj) return detach();
  if (t.kind === "text" && obj.kind === "section") {
    const value = t.field ? obj.section[t.field] : null;
    if (!value || !t.quote) return detach();
    const o = t.offsets;
    if (o && value.slice(o.start, o.end) === t.quote) return fit({}, false);
    const at = value.indexOf(t.quote);
    if (at < 0) return detach();
    return fit({ offsets: { start: at, end: at + t.quote.length } }, true);
  }
  return fit({}, false);
}

// ------------------------------------------------------------------ reload ----

/**
 * Re-freeze the sidecars that are new or changed (PROTOCOL §8.10). A timeline sidecar that does not parse is not loaded
 * (warning; the frozen timeline stays). The script is re-resolved when its sidecar is new/changed, or when the timeline
 * was reloaded and the frozen script came from that sidecar (its beats may place differently). Nothing to load = no
 * write and no event.
 */
export async function reloadSidecars(reviewDir: string): Promise<ReloadSidecarsResult> {
  const status = await sidecarsStatus(reviewDir);
  const review = await readReview(reviewDir);
  const none: ReloadSidecarsResult = { review, reloaded: { timeline: false, script: false }, comments: { kept: 0, moved: [], detached: [] }, warnings: [] };
  if (!status.available) return none;
  const paths = sidecarPaths(reviewDir, review);
  const warnings: string[] = [];
  const duration = review.video.duration ?? null;

  let timeline: FrozenTimeline | null = null;
  if (pending(status.timeline.state)) {
    const tl = await resolveTimeline(paths.video, { videoDuration: duration });
    if (tl?.origin === "sidecar" && path.resolve(tl.sourceFile ?? "") === path.resolve(paths.timeline)) timeline = tl;
    else warnings.push(`${status.timeline.file} could not be loaded: ${tl?.warnings?.find((w) => w.startsWith("ignored")) ?? "it is not a valid timeline"}`);
    if (timeline) warnings.push(...(timeline.warnings ?? []));
    // BL-169: a round keeps the tracks its sidecar does not bring (they came from its manifest)
    if (timeline && paths.video.endsWith(".round")) timeline = { ...timeline, timeline: completeTracks(timeline.timeline, await readTimeline(reviewDir)) };
  }

  let script: FrozenScript | null = null;
  const scriptFromSidecar = review.script?.sourceFile && path.resolve(fromReview(reviewDir, review.script.sourceFile)) === path.resolve(paths.script);
  if (pending(status.script.state) || (timeline && status.script.state === "same" && scriptFromSidecar)) {
    const r = await resolveScript(paths.video, {
      timeline: timeline?.timeline ?? (await readTimeline(reviewDir)),
      videoDuration: duration,
      videoHash: review.video.fingerprint?.hash ?? null,
    });
    warnings.push(...r.warnings);
    script = r.frozen;
  }
  if (!timeline && !script) return { ...none, warnings };

  const r = await refreezeSidecars(reviewDir, { timeline, script, reanchor: reanchorTarget });
  return {
    review: r.review,
    reloaded: { timeline: !!timeline, script: !!script },
    comments: { kept: r.kept.length, moved: r.moved, detached: r.detached },
    warnings,
  };
}
