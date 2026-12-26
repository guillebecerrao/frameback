/**
 * Projects over HTTP (EP-006 N2): the project index of a root (`frameback serve --root`), `GET /api/projects`,
 * `GET /api/project` and `POST /api/project/open-review`. The contract (manifest, naming, classification, confinement,
 * discovery) lives in core/project.ts and is only used here; capabilities in capabilities.ts.
 *
 * Every path that arrives is relative and goes through `safeResolve`; nothing in a response is absolute.
 */
import { readDraftsState } from "./drafts.js";
import { parseBrands } from "../core/brands.js";
import { redactWarnings } from "./redact.js";
import { baseOf, pieceBaseOf } from "./piece-base.js";
import fsp from "node:fs/promises";
import path from "node:path";
import express, { type Express, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import {
  ARTIFACT_KEYS,
  DEFAULT_LAYOUT,
  classify,
  isReviewableVideo,
  isReviewableAsset,
  reviewableAssetName,
  assetReviewStem,
  legacyVersionOf,
  listShowcaseDirs,
  layoutRank,
  locateShowcaseDir,
  mediaKindOf,
  nodeDiscoverFs,
  discover,
  safeResolve,
  checkRelPath,
  readReview,
  listComments,
  readEvents,
  readAttendance,
  tallyComments,
  isAssetNotice,
  isCoverDone,
  reviewExists,
  type ReviewTally,
  EVENTS_FILE,
  REVIEW_DIR_NAME,
  type ArtifactKey,
  type AssetClass,
  type Classification,
  type DirEntryLike,
  type DiscoverFs,
  type DiscoveredProject,
  type DiscoverResult,
  type FileEntry,
  type FinalPointer,
  type FinalState,
  type OpenReviewResponse,
  type PieceSummary,
  type ProjectDetail,
  type ProjectLayout,
  type ProjectReviewInfo,
  type ProjectSummary,
  type ProjectsResponse,
  type ReviewSummary,
  type ReviewableVideo,
  type ArtifactState,
  readFreed,
  reviewDirForVideo,
} from "../core/index.js";
import { can } from "./capabilities.js";
import type { Principal } from "./capabilities.js";
import { ROUND_FOLDER, type OpenedRound, type RefusedRound } from "./live.js";
import type { Registry, RegistryEntry } from "./registry.js";
import { isTrustedLocal } from "./share.js";
import { assetRequests, summarizeRequests } from "./requests.js";
import { assetStatusesOf, type StatusReview } from "./asset-status.js";
import { carriedCoverOf, readPendingState } from "./cover-state.js";
import { readOwnerSeen } from "./owner-seen.js";
import { readSeenAt, seenSig } from "./seen.js";
import { readFinalState } from "./final-state.js";
import { putBackStaged } from "./trash.js";
import { readState } from "./archive-store.js";

/** Projects per page of `GET /api/projects`. */
export const PROJECTS_PAGE = 200;

// ------------------------------------------------------------------ index ----

/**
 * In-memory index of the projects under a root. It is a cache, never the truth: the discovery result is reused while
 * every directory the walk read (and the manifests / deliveries / final folders it stat'ed) keeps its mtime; any
 * change re-runs the walk. Activity is not cached (see `scanProject`): it is recomputed per call.
 */
export class ProjectIndex {
  private cached: { result: DiscoverResult; sig: Map<string, number | null> } | null = null;
  private inflight: Promise<DiscoverResult> | null = null;

  constructor(readonly root: string) {}

  /** The discovery result; re-walks only when a directory it depends on changed. */
  async get(): Promise<DiscoverResult> {
    if (this.cached && (await sigValid(this.cached.sig))) return this.cached.result;
    if (this.inflight) return this.inflight;
    const run = (async () => {
      const sig = new Map<string, number | null>();
      const result = await discover(this.root, { fs: recordingFs(sig) });
      // a root that cannot be read, or a partial walk, is never reused: the next call tries again
      this.cached = result.rootError || result.truncated ? null : { result, sig };
      return result;
    })();
    this.inflight = run;
    try {
      return await run;
    } finally {
      this.inflight = null;
    }
  }

  /** The indexed project whose path is exactly `rel` (no nested projects, so a prefix match is not needed). */
  async find(rel: string): Promise<DiscoveredProject | null> {
    return (await this.get()).projects.find((p) => p.path === rel) ?? null;
  }
}

/** Every project of the root, with where it is. */
export async function projectRefs(index: ProjectIndex): Promise<{ abs: string; dp: DiscoveredProject }[]> {
  const { projects } = await index.get();
  const rootReal = await fsp.realpath(index.root).catch(() => index.root);
  return projects.map((dp) => ({ abs: path.join(rootReal, ...dp.path.split("/")), dp }));
}

async function sigValid(sig: Map<string, number | null>): Promise<boolean> {
  const entries = [...sig];
  for (let i = 0; i < entries.length; i += 64) {
    const ok = await Promise.all(
      entries.slice(i, i + 64).map(async ([p, mtime]) => {
        try {
          return (await fsp.lstat(p)).mtimeMs === mtime;
        } catch {
          return mtime === null;
        }
      }),
    );
    if (ok.includes(false)) return false;
  }
  return true;
}

/** The node fs of `discover`, noting the mtime of every directory read and path stat'ed (taken before the read). */
function recordingFs(sig: Map<string, number | null>): DiscoverFs {
  const note = async (p: string) => {
    try {
      sig.set(p, (await fsp.lstat(p)).mtimeMs);
    } catch {
      sig.set(p, null);
    }
  };
  return {
    async readdir(dir) {
      await note(dir);
      return nodeDiscoverFs.readdir(dir);
    },
    async lstat(p) {
      await note(p);
      return nodeDiscoverFs.lstat(p);
    },
    readFile: (p) => nodeDiscoverFs.readFile(p),
  };
}

// ------------------------------------------------------------------- scan ----

interface ScanFile {
  /** relative to the project */
  rel: string;
  name: string;
  type: "file" | "dir";
  size: number | null;
  mtimeMs: number;
  cls: Classification;
  /** BL-169: a round folder counted as a video of the piece (its `type` then reads "file") */
  round?: true;
}

interface ReviewDir {
  /** the video this review belongs to, relative to the project */
  videoRel: string;
  /** absolute, already checked to stay inside the project */
  abs: string;
}

interface ProjectScan {
  files: ScanFile[];
  /** max mtime: manifest, deliveries, final, their files and the `events.ndjson` of the project's reviews */
  activityMs: number | null;
}

/** Absolute path of a project sub-directory, or null when it is missing, not a directory or leaves the project. */
async function safeDir(projectAbs: string, rel: string): Promise<string | null> {
  const r = await safeResolve(projectAbs, rel);
  if (!r.ok) return null;
  try {
    return (await fsp.stat(r.abs)).isDirectory() ? r.abs : null;
  } catch {
    return null;
  }
}

/**
 * The showcase folders (BL-090: `entregas/<piece>/`, `entregas/<piece>/anteriores/`, `final/<piece>/`, plus the flat
 * legacy `entregas/`, `entregas/anteriores/`, `final/`), classified. Symlinks and dot entries are never listed; the
 * showcase folders themselves are not entries (non-piece sub-folders such as `entregas/muestras/` are, unclassified).
 */
async function scanShowcase(projectAbs: string, dp: DiscoveredProject, showcase: ShowcaseDirList): Promise<ScanFile[]> {
  const layout = dp.layout;
  const reserved = new Set([...Object.values(layout), ...showcase.map((d) => d.dir)]);
  const out: ScanFile[] = [];
  for (const dirRel of showcase.map((d) => d.dir)) {
    const abs = await safeDir(projectAbs, dirRel);
    if (!abs) continue;
    let entries: DirEntryLike[];
    try {
      entries = await nodeDiscoverFs.readdir(abs);
    } catch {
      continue;
    }
    await Promise.all(
      entries.map(async (e) => {
        if (e.name.startsWith(".") || e.isSymbolicLink()) return;
        const rel = `${dirRel}/${e.name}`;
        if (reserved.has(rel)) return; // a piece folder or `anteriores/` inside its parent
        if (!e.isFile() && !e.isDirectory()) return;
        try {
          const st = await nodeDiscoverFs.lstat(path.join(abs, e.name));
          const cls = classify(rel, { layout, template: dp.template });
          if (cls.class === "hidden") return;
          out.push({ rel, name: e.name, type: e.isDirectory() ? "dir" : "file", size: e.isFile() ? st.size : null, mtimeMs: st.mtimeMs, cls });
        } catch {
          /* vanished */
        }
      }),
    );
  }
  return out.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/** Directories `<where>/review/<stem>/` next to the videos of a project (EP-006 §3), each confined to the project. */
export async function findReviewDirs(projectAbs: string, layout: ProjectLayout, showcase: ShowcaseDirList): Promise<{ stemDir: string; parentRel: string; stem: string; abs: string }[]> {
  const out: { stemDir: string; parentRel: string; stem: string; abs: string }[] = [];
  const parents = showcase.filter((d) => d.area !== "final").map((d) => d.dir);
  for (const parentRel of new Set([...parents, layout.workshop, ""])) {
    const base = parentRel ? `${parentRel}/${REVIEW_DIR_NAME}` : REVIEW_DIR_NAME;
    const abs = await safeDir(projectAbs, base);
    if (!abs) continue;
    let entries: DirEntryLike[];
    try {
      entries = await nodeDiscoverFs.readdir(abs);
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink() || e.name.startsWith(".")) continue;
      const d = await safeDir(projectAbs, `${base}/${e.name}`);
      if (d) out.push({ stemDir: `${base}/${e.name}`, parentRel, stem: e.name, abs: d });
    }
  }
  return out;
}

async function mtimeOf(file: string): Promise<number | null> {
  try {
    return (await fsp.lstat(file)).mtimeMs;
  } catch {
    return null;
  }
}

/** Fresh scan of a project: classified showcase files and activity (never cached, so touching a file shows up). */
type ShowcaseDirList = Awaited<ReturnType<typeof listShowcaseDirs>>;

async function scanProject(projectAbs: string, dp: DiscoveredProject, live = false): Promise<ProjectScan & { reviewDirs: Awaited<ReturnType<typeof findReviewDirs>>; showcase: ShowcaseDirList }> {
  const showcase = await listShowcaseDirs(projectAbs, dp.layout);
  const [scanned, reviewDirs] = await Promise.all([scanShowcase(projectAbs, dp, showcase), findReviewDirs(projectAbs, dp.layout, showcase)]);
  const files = live ? await Promise.all(scanned.map((f) => asLiveVersion(projectAbs, f))) : scanned;
  const times: number[] = [];
  if (dp.activityMs != null) times.push(dp.activityMs);
  const manifest = dp.manifestFile ? await mtimeOf(path.join(projectAbs, dp.manifestFile)) : null;
  if (manifest != null) times.push(manifest);
  for (const d of showcase.map((x) => x.dir)) {
    const m = await mtimeOf(path.join(projectAbs, ...d.split("/")));
    if (m != null) times.push(m);
  }
  for (const f of files) times.push(f.mtimeMs);
  for (const r of reviewDirs) {
    const m = await mtimeOf(path.join(r.abs, EVENTS_FILE));
    if (m != null) times.push(m);
  }
  return { files, reviewDirs, showcase, activityMs: times.length ? Math.max(...times) : null };
}

/** BL-169: a `<name>_vNN.round/` folder with its manifest counts as a video of the piece (only with `--live-trial`). */
async function asLiveVersion(projectAbs: string, f: ScanFile): Promise<ScanFile> {
  if (f.type !== "dir" || !ROUND_FOLDER.test(f.name)) return f;
  const manifest = await plainFile(projectAbs, `${f.rel}/manifest.json`);
  if (!manifest) return f;
  const cls = { ...f.cls, ...(f.cls.asset ? { asset: { ...f.cls.asset, artifact: "video" as const, mediaKind: "video" as const } } : {}) };
  delete cls.reason;
  return { ...f, type: "file", size: null, mtimeMs: manifest.mtimeMs, cls, round: true };
}

// ------------------------------------------------------------------ views ----

interface ReviewFacts {
  total: number;
  open: number;
  /** BL-123: what the comments ask of the owner (existing comment states only) */
  tally: ReviewTally;
  /** BL-123: the owner's first open (`.owner.json`), null = never recorded */
  seenAt: string | null;
  /** BL-123: the first human event of the review */
  firstHumanAt: string | null;
  state: ReviewInfoState;
  round: number;
  approvedFinal: boolean;
  /** BL-136: what the cover / text status needs (live comments of an asset review; cover changes of a video's) */
  status: StatusReview;
  /** base name of the video the review points at (`review.json` → video.file) */
  videoName: string;
}
type ReviewInfoState = ProjectReviewInfo["state"];

/** Comment counts per review, reused while `events.ndjson` keeps its mtime and size. */
class ReviewFactsCache {
  private readonly map = new Map<string, { sig: string; facts: ReviewFacts }>();

  async get(reviewDir: string): Promise<ReviewFacts | null> {
    let sig = "none";
    try {
      const st = await fsp.lstat(path.join(reviewDir, EVENTS_FILE));
      sig = `${st.mtimeMs}:${st.size}`;
    } catch {
      /* no events yet */
    }
    sig += `|${await seenSig(reviewDir)}`; // BL-123: the owner's first open changes no event
    const hit = this.map.get(reviewDir);
    if (hit && hit.sig === sig) return hit.facts;
    let facts: ReviewFacts | null = null;
    try {
      const [review, comments, events, seenAt] = await Promise.all([readReview(reviewDir), listComments(reviewDir), readEvents(reviewDir), readSeenAt(reviewDir)]);
      const tally = tallyComments(comments, review.state);
      facts = {
        state: review.state,
        round: review.round,
        approvedFinal: !!review.approvedFinal,
        videoName: path.posix.basename(review.video.file.split("\\").join("/")),
        total: comments.filter((c) => !isAssetNotice(c)).length,
        open: tally.open,
        tally,
        seenAt,
        firstHumanAt: events.find((e) => e.actor === "human")?.at ?? null,
        status: {
          id: review.id,
          choice: (review.subject?.kind === "image-set" && review.choice) || null,
          seenAt,
          size: review.video,
          comments: comments.filter((c) => (review.subject && review.subject.kind !== "video") || c.request?.kind === "cover"),
        },
      };
    } catch {
      facts = null;
    }
    // what could not be read is tried again: repairing the file changes no event
    if (facts) this.map.set(reviewDir, { sig, facts });
    else this.map.delete(reviewDir);
    return facts;
  }
}

/** BL-141: a cover change the video already carries is not a comment left to send. */
async function withoutDoneCover({ tally, status }: ReviewFacts, videoAbs: string): Promise<Pick<ReviewTally, "toProcess" | "needsSince">> {
  const { toProcess, needsSince } = tally;
  const asked = toProcess ? status.comments.filter((c) => c.request?.kind === "cover" && c.carriedFrom == null && c.agent.status === "pending" && (c.human.status === "open" || c.human.status === "reopened") && !c.thread.some((m) => m.author === "agent")) : [];
  if (!asked.length) return { toProcess, needsSince };
  const carries = (await carriedCoverOf(videoAbs))?.cover ?? null;
  const left = toProcess - asked.filter((c) => isCoverDone(c, carries)).length;
  return { toProcess: left, needsSince: left || tally.toAnswer ? needsSince : null };
}

const LIVE_STATES = new Set<ReviewInfoState>(["reviewing", "submitted", "processing"]);

const iso = (ms: number | null): string | null => (ms == null ? null : new Date(ms).toISOString());

function reviewDirOfVideo(dirs: Awaited<ReturnType<typeof findReviewDirs>>, videoRel: string): string | null {
  const dir = videoRel.includes("/") ? videoRel.slice(0, videoRel.lastIndexOf("/")) : "";
  const name = videoRel.slice(videoRel.lastIndexOf("/") + 1);
  const stem = name.slice(0, name.length - path.extname(name).length);
  return dirs.find((r) => r.parentRel === dir && r.stem === stem)?.abs ?? null;
}

const isVideoAsset = (f: ScanFile) => f.type === "file" && f.cls.asset?.artifact === "video" && !f.cls.asset.sidecar && f.cls.asset.mediaKind === "video";

function mainPiece(dp: DiscoveredProject, files: ScanFile[]): string | null {
  const pieces = new Set(files.filter((f) => f.cls.class === "current" && isVideoAsset(f)).map((f) => f.cls.asset!.piece));
  if (!pieces.size) return null;
  for (const p of dp.manifest?.pieces ?? []) if (pieces.has(p.id)) return p.id;
  return [...pieces].sort()[0];
}

async function summarize(
  projectAbs: string,
  dp: DiscoveredProject,
  scan: Awaited<ReturnType<typeof scanProject>>,
  facts: ReviewFactsCache,
): Promise<ProjectSummary> {
  const main = mainPiece(dp, scan.files);
  const currentVideos = scan.files.filter((f) => f.cls.class === "current" && isVideoAsset(f));
  const versions = currentVideos.filter((f) => f.cls.asset!.piece === main).map((f) => f.cls.asset!.version ?? 0);
  let openComments = 0;
  for (const v of currentVideos) {
    const dir = reviewDirOfVideo(scan.reviewDirs, v.rel);
    if (dir) openComments += (await facts.get(dir))?.open ?? 0;
  }
  const manifestFinals = Object.values(dp.manifest?.finals ?? {}).some((f) => f && Object.keys(f).length > 0);
  // BL-127: pieces whose final video the owner reopened
  const finalStates = await Promise.all(Object.keys(dp.manifest?.finals ?? {}).map((piece) => readFinalState(projectAbs, dp, piece).catch(() => null)));
  const reopenedFinals = finalStates.filter((s) => s?.reopened).length;
  const hasFinal = manifestFinals || scan.files.some((f) => f.cls.class === "final" && f.type === "file");
  // BL-112: the agent requests at a glance (owner / local only, as every project route)
  const requests = await summarizeRequests(await fsp.realpath(projectAbs).catch(() => projectAbs), dp).catch(() => null);
  const archived = (await readState(await fsp.realpath(projectAbs)).catch(() => null))?.copies.at(-1);
  return {
    path: dp.path,
    name: dp.name,
    template: dp.template,
    ...(archived ? { archived: { at: archived.at, disk: archived.disk } } : {}),
    manifest: dp.manifestFile === null ? "none" : dp.manifestError ? "invalid" : "ok",
    ...(dp.manifestError ? { manifestError: dp.manifestError } : {}),
    activityAt: iso(scan.activityMs),
    currentVersion: versions.length ? Math.max(...versions) : null,
    openComments,
    hasFinal,
    ...(reopenedFinals ? { reopenedFinals } : {}),
    thumbUrl: null,
    ...(requests ? { requests } : {}),
  };
}

const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** Runs `fn` over `items` with at most `limit` in flight. */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

function toEntry(f: ScanFile, registry: Registry, projectAbs: string): FileEntry {
  const media = f.round ? "video" : mediaKindOf(f.name);
  let rid: string | null | undefined;
  if (f.type === "file" && media === "video" && (f.cls.class === "current" || f.cls.class === "previous")) {
    rid = registry.byVideo(path.join(projectAbs, ...f.rel.split("/")))?.rid ?? null;
  }
  return {
    name: f.name,
    path: f.rel,
    type: f.type,
    size: f.size,
    mtime: iso(f.mtimeMs),
    class: f.cls.class,
    media: f.type === "dir" ? "other" : media,
    ...(f.cls.asset ? { asset: f.cls.asset } : {}),
    ...(f.cls.reason ? { reason: f.cls.reason } : {}),
    ...(rid !== undefined ? { rid } : {}),
  };
}

/** A regular file (not a symlink) directly inside the project at `rel`, or null. */
export async function plainFile(projectAbs: string, rel: string): Promise<{ size: number; mtimeMs: number } | null> {
  const r = await safeResolve(projectAbs, rel);
  if (!r.ok || toPosixRel(projectAbs, r.abs) !== rel) return null; // a symlink somewhere in the path
  try {
    const st = await fsp.lstat(r.abs);
    return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : null;
  } catch {
    return null;
  }
}

const toPosixRel = (rootAbs: string, abs: string) => path.relative(rootAbs, abs).split(path.sep).join("/");

/**
 * BL-086: the rows of the Review section. Existing reviews come from every `review/<stem>/` the project has (their
 * video is `<dir>/<stem>.<ext>`, the extension taken from `review.json`); videos without review are the ones
 * `isReviewableVideo` accepts: the showcase (current/previous) and, in a legacy project, the free names directly in the
 * root and the workshop. Never recursive, never `raw/`. Most recent first.
 */
async function listReviewables(
  projectAbs: string,
  dp: DiscoveredProject,
  scan: Awaited<ReturnType<typeof scanProject>>,
  registry: Registry,
  facts: ReviewFactsCache,
  live: boolean,
): Promise<ReviewableVideo[]> {
  const opts = { layout: dp.layout, template: dp.template };
  const rows = new Map<string, { size: number | null; mtimeMs: number | null; reviewDir: string | null; missing: boolean; subject?: "image-set" | "post" }>();
  // EP-004 (BL-058): one row per asset artifact + version (`<dir>/<review stem>` -> the primary file: lowest variant letter)
  const assetRows = new Map<string, string>();
  const assetKey = (rel: string): string | null => {
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    const a = reviewableAssetName(name);
    const stem = a ? assetReviewStem(a) : null;
    return stem ? `${rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ""}/${stem}` : null;
  };
  for (const f of scan.files) {
    if (f.type === "file" && (f.round || isReviewableVideo(f.rel, opts))) rows.set(f.rel, { size: f.size, mtimeMs: f.mtimeMs, reviewDir: null, missing: false });
    else if (f.type === "file" && isReviewableAsset(f.rel, opts)) {
      const key = assetKey(f.rel);
      const known = key ? assetRows.get(key) : undefined;
      if (!key || (known && known < f.rel)) continue;
      if (known) rows.delete(known);
      assetRows.set(key, f.rel);
      rows.set(f.rel, { size: f.size, mtimeMs: f.mtimeMs, reviewDir: null, missing: false, subject: f.cls.asset?.artifact === "post" ? "post" : "image-set" });
    }
  }
  if (dp.template === "none") {
    for (const dirRel of new Set(["", dp.layout.workshop])) {
      const abs = dirRel ? await safeDir(projectAbs, dirRel) : projectAbs;
      if (!abs || (dirRel && toPosixRel(projectAbs, abs) !== dirRel)) continue;
      let entries: DirEntryLike[];
      try {
        entries = await nodeDiscoverFs.readdir(abs);
      } catch {
        continue;
      }
      for (const e of entries) {
        if (!e.isFile() || e.isSymbolicLink() || e.name.startsWith(".")) continue;
        const rel = dirRel ? `${dirRel}/${e.name}` : e.name;
        if (rows.has(rel) || !isReviewableVideo(rel, opts)) continue;
        try {
          const st = await fsp.lstat(path.join(abs, e.name));
          rows.set(rel, { size: st.size, mtimeMs: st.mtimeMs, reviewDir: null, missing: false });
        } catch {
          /* vanished */
        }
      }
    }
  }
  // existing reviews, wherever their video is (a review next to a non-reviewable video still shows; it opens by rid)
  for (const d of scan.reviewDirs) {
    const info = await facts.get(d.abs);
    if (!info) continue;
    const ext = path.posix.extname(info.videoName);
    if (ext === ".round" && !live) continue; // BL-169: not offered without `--live-trial`
    const named = reviewableAssetName(info.videoName);
    const isAsset = !!named && assetReviewStem(named) === d.stem;
    if (!ext || (!isAsset && info.videoName !== `${d.stem}${ext}`)) continue; // review.json does not name this folder's video
    if (isAsset) {
      const sameRow = assetRows.get(`${d.parentRel}/${d.stem}`);
      if (sameRow) {
        rows.get(sameRow)!.reviewDir = d.abs;
        continue;
      }
    }
    const rel = d.parentRel ? `${d.parentRel}/${info.videoName}` : info.videoName;
    const known = rows.get(rel);
    if (known) {
      known.reviewDir = d.abs;
      continue;
    }
    const st = await plainFile(projectAbs, rel);
    rows.set(rel, { size: st?.size ?? null, mtimeMs: st?.mtimeMs ?? null, reviewDir: d.abs, missing: !st, ...(isAsset ? { subject: named!.artifact === "post" ? ("post" as const) : ("image-set" as const) } : {}) });
  }

  const freed = await readFreed(projectAbs);
  const out: (ReviewableVideo & { sortMs: number })[] = [];
  for (const [rel, r] of rows) {
    const name = rel.slice(rel.lastIndexOf("/") + 1);
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    const asset = classify(rel, opts).asset;
    const info = r.reviewDir ? await facts.get(r.reviewDir) : null;
    const gone = r.missing ? freed.get(name) : undefined; // EP-009: the owner freed its space; the review still opens
    const rid = r.missing && !gone ? null : registry.byVideo(path.join(projectAbs, ...rel.split("/")))?.rid ?? null;
    const eventsMs = r.reviewDir ? await mtimeOf(path.join(r.reviewDir, EVENTS_FILE)) : null;
    const sortMs = Math.max(r.mtimeMs ?? 0, eventsMs ?? 0);
    const toSend = info ? await withoutDoneCover(info, path.join(projectAbs, ...rel.split("/"))) : null;
    out.push({
      file: rel,
      name,
      dir,
      size: r.size,
      mtime: iso(r.mtimeMs),
      version: asset && !asset.sidecar ? asset.version : legacyVersionOf(name),
      // BL-090: a free (legacy) name in a piece folder belongs to that folder's piece
      piece: asset?.piece ?? locateShowcaseDir(dir, dp.layout)?.piece ?? null,
      rid,
      review: info
        ? {
            state: info.state,
            round: info.round,
            counts: { total: info.total, open: info.open, resolved: info.tally.resolved, toVerify: info.tally.toVerify, toAnswer: info.tally.toAnswer, ...toSend! },
            approvedFinal: info.approvedFinal,
            seenAt: info.seenAt,
            firstHumanAt: info.firstHumanAt,
            // BL-122: presence and a Process review nobody took, for the reviews still going on (not delivered / closed)
            ...(!r.missing && r.reviewDir && LIVE_STATES.has(info.state) ? { agent: await readAttendance(r.reviewDir, info.state).catch(() => undefined) } : {}),
          }
        : null,
      missing: r.missing,
      ...(gone ? { freed: { at: gone.at, by: gone.by } } : {}),
      openable: (!r.missing || !!gone) && (rid !== null || isReviewableVideo(rel, opts) || isReviewableAsset(rel, opts)),
      activityAt: iso(sortMs || null),
      ...(r.subject ? { subject: r.subject } : {}),
      sortMs,
    });
  }
  out.sort((a, b) => b.sortMs - a.sortMs || (b.version ?? -1) - (a.version ?? -1) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  return out.map(({ sortMs: _s, ...row }) => row);
}

export interface PieceVideo {
  piece: string;
  label?: string;
  /** relative to the project */
  rel: string;
  version: number | null;
  isFinal: boolean;
}

/**
 * BL-126: the video each piece stands at now: its highest current version (the one `GET /api/project` lists first), or
 * its approved final when every version was archived. A piece with neither was retired and is left out.
 */
export async function currentPieceVideos(projectAbs: string, dp: DiscoveredProject): Promise<PieceVideo[]> {
  const files = (await scanShowcase(projectAbs, dp, await listShowcaseDirs(projectAbs, dp.layout))).filter(
    (f) => isVideoAsset(f) && (f.cls.class === "current" || f.cls.class === "previous"),
  );
  const out: PieceVideo[] = [];
  for (const piece of new Set(files.map((f) => f.cls.asset!.piece))) {
    const base = await pieceBaseOf(projectAbs, dp, piece);
    const mine = files.filter((f) => f.cls.asset!.piece === piece && (!base || baseOf(f.cls.asset!) === base));
    const from = dp.manifest?.finals?.[piece]?.video?.from;
    const current = mine
      .filter((f) => f.cls.class === "current")
      .sort((a, b) => (b.cls.asset!.version ?? 0) - (a.cls.asset!.version ?? 0) || layoutRank(b.rel, dp.layout) - layoutRank(a.rel, dp.layout))[0];
    const file = current ?? mine.find((f) => f.rel === from);
    if (!file) continue;
    const label = dp.manifest?.pieces?.find((p) => p.id === piece)?.label;
    out.push({ piece, ...(label ? { label } : {}), rel: file.rel, version: file.cls.asset!.version ?? null, isFinal: file.rel === from });
  }
  return out;
}

async function detail(
  projectAbs: string,
  dp: DiscoveredProject,
  registry: Registry,
  facts: ReviewFactsCache,
  live: boolean,
): Promise<ProjectDetail> {
  const scan = await scanProject(projectAbs, dp, live);
  const project = await summarize(projectAbs, dp, scan, facts);

  const pieceIds = new Map<string, { declared: boolean; label?: string; platforms?: string[]; format: PieceSummary["format"] }>();
  const formatOf = (id: string) => id.split("-")[0] as PieceSummary["format"];
  for (const p of dp.manifest?.pieces ?? []) pieceIds.set(p.id, { declared: true, label: p.label, platforms: p.platforms, format: formatOf(p.id) });

  type Bucket = { current: FileEntry[]; previous: FileEntry[]; final: FinalPointer | null };
  const buckets = new Map<string, Map<ArtifactKey, Bucket>>();
  const bucketOf = (piece: string, artifact: ArtifactKey): Bucket => {
    if (!pieceIds.has(piece)) pieceIds.set(piece, { declared: false, format: formatOf(piece) });
    let arts = buckets.get(piece);
    if (!arts) buckets.set(piece, (arts = new Map()));
    let b = arts.get(artifact);
    if (!b) arts.set(artifact, (b = { current: [], previous: [], final: null }));
    return b;
  };

  const unclassified: FileEntry[] = [];
  const finalsByKey = new Map<string, { entry: ScanFile }>();
  // the same file name in two layouts (publicacion/, piece folder, flat folders): the newest layout is the one listed
  const bestRank = new Map<string, number>();
  const keyOf = (f: ScanFile) => `${f.cls.class}|${f.cls.asset?.name}`;
  for (const f of scan.files) if (f.cls.asset && f.type === "file") bestRank.set(keyOf(f), Math.max(bestRank.get(keyOf(f)) ?? 0, layoutRank(f.rel, dp.layout)));
  const bases = new Map<string, string | null>();
  for (const f of scan.files) {
    if (f.cls.asset && f.type === "file" && layoutRank(f.rel, dp.layout) < (bestRank.get(keyOf(f)) ?? 0)) continue;
    // a foreign `<topic>_<situation>` is not this piece's file (PROTOCOL §9.3): listed as unclassified with the reason
    const a0 = f.cls.asset;
    if (a0 && f.type === "file" && !a0.sidecar && (f.cls.class === "current" || f.cls.class === "previous" || f.cls.class === "final")) {
      if (!bases.has(a0.piece)) bases.set(a0.piece, await pieceBaseOf(projectAbs, dp, a0.piece));
      const base = bases.get(a0.piece);
      if (base && baseOf(a0) !== base) {
        unclassified.push(toEntry({ ...f, cls: { ...f.cls, class: "unclassified", reason: `its base '${baseOf(a0)}' is not this piece's ('${base}')` } }, registry, projectAbs));
        continue;
      }
    }
    const cls: AssetClass = f.cls.class;
    const asset = f.cls.asset;
    if (cls === "unclassified") {
      if (!asset?.sidecar) unclassified.push(toEntry(f, registry, projectAbs));
      continue;
    }
    if (!asset || asset.sidecar || f.type !== "file") continue;
    if (cls === "current") bucketOf(asset.piece, asset.artifact).current.push(toEntry(f, registry, projectAbs));
    else if (cls === "previous") bucketOf(asset.piece, asset.artifact).previous.push(toEntry(f, registry, projectAbs));
    else if (cls === "final") {
      bucketOf(asset.piece, asset.artifact);
      const key = `${asset.piece}/${asset.artifact}`;
      const prev = finalsByKey.get(key);
      if (!prev || prev.entry.mtimeMs < f.mtimeMs) finalsByKey.set(key, { entry: f });
    }
  }
  // versions newest first; then by variant
  const byVersion = (a: FileEntry, b: FileEntry) => (b.asset?.version ?? 0) - (a.asset?.version ?? 0) || (a.asset?.variant ?? "").localeCompare(b.asset?.variant ?? "");
  for (const arts of buckets.values()) for (const b of arts.values()) (b.current.sort(byVersion), b.previous.sort(byVersion));

  // final pointers: the manifest is authoritative; a `_final` file without a pointer still shows (from unknown)
  for (const [piece, finals] of Object.entries(dp.manifest?.finals ?? {})) {
    for (const [artifact, pointer] of Object.entries(finals ?? {})) if (pointer) bucketOf(piece, artifact as ArtifactKey).final = pointer as FinalPointer;
  }
  for (const [key, { entry }] of finalsByKey) {
    const [piece, artifact] = key.split("/") as [string, ArtifactKey];
    const b = bucketOf(piece, artifact);
    if (!b.final) b.final = { file: entry.rel, from: "", at: iso(entry.mtimeMs)! };
  }

  const order = [...pieceIds.keys()];
  const declared = (dp.manifest?.pieces ?? []).map((p) => p.id);
  order.sort((a, b) => {
    const ia = declared.indexOf(a);
    const ib = declared.indexOf(b);
    if (ia >= 0 || ib >= 0) return (ia < 0 ? 1e9 : ia) - (ib < 0 ? 1e9 : ib);
    return a < b ? -1 : a > b ? 1 : 0;
  });
  const finalStates = new Map<string, FinalState | null>();
  for (const id of order) finalStates.set(id, await readFinalState(projectAbs, dp, id));
  const pieces: PieceSummary[] = order.map((id) => {
    const meta = pieceIds.get(id)!;
    const arts = buckets.get(id) ?? new Map<ArtifactKey, Bucket>();
    const artifacts: ArtifactState[] = ARTIFACT_KEYS.filter((k) => arts.has(k)).map((k) => ({
      artifact: k,
      ...arts.get(k)!,
      ...(k === "video" ? { finalState: finalStates.get(id) ?? null } : {}),
    }));
    return {
      id,
      format: meta.format,
      ...(meta.label ? { label: meta.label } : {}),
      ...(meta.platforms ? { platforms: meta.platforms } : {}),
      declared: meta.declared,
      artifacts,
    };
  });

  // BL-136: where the cover and the post text of each piece stand
  const real = await fsp.realpath(projectAbs).catch(() => projectAbs);
  const [requests, seen, queue] = await Promise.all([assetRequests(real, dp), readOwnerSeen(real), readPendingState(real)]);
  const fileByRel = new Map(scan.files.map((f) => [f.rel, f]));
  const dirsByStem = new Map<string, string[]>();
  for (const d of scan.reviewDirs) dirsByStem.set(d.stem, [...(dirsByStem.get(d.stem) ?? []), d.stemDir]);
  const absOfDir = new Map(scan.reviewDirs.map((d) => [d.stemDir, d.abs]));
  await pool(pieces, 8, async (p) => {
    const arts = buckets.get(p.id);
    p.assets = await assetStatusesOf({
      piece: p,
      projectAbs: real,
      files: (k) => arts?.get(k) ?? { current: [], previous: [], final: null },
      finalFile: (k, rel) => fileByRel.get(rel) ?? finalsByKey.get(`${p.id}/${k}`)?.entry ?? null,
      review: async (file, stem) => {
        const beside = `${path.posix.dirname(file)}/${REVIEW_DIR_NAME}/${stem}`;
        const abs = absOfDir.get(absOfDir.has(beside) ? beside : dirsByStem.get(stem)?.[0] ?? "");
        if (!abs) return null;
        return (await facts.get(abs))?.status ?? ((await reviewExists(abs)) ? "unreadable" : null);
      },
      rid: (file) => registry.byVideo(path.join(projectAbs, ...file.split("/")))?.rid ?? null,
      requests,
      seen,
      queue,
    });
  });

  const reviewables = await listReviewables(projectAbs, dp, scan, registry, facts, live);
  // BL-107: "is the final" comes ONLY from the current pointer's `from` (the review mark is history); read-only
  // BL-127: for a video, where that version is now (the producer archives it in `anteriores/` when it delivers the next)
  const approvedFroms = new Set(pieces.flatMap((p) => p.artifacts.map((a) => a.finalState?.source ?? a.final?.from).filter((f): f is string => !!f)));
  const reopenedSources = new Set([...finalStates.values()].filter((s) => s?.reopened).map((s) => s!.source));
  // BL-123: on every row (also one without a review), so the list can show "Final ✓" from the pointer, not the review state
  for (const r of reviewables) {
    if (approvedFroms.has(r.file)) r.isFinal = true;
    if (reopenedSources.has(r.file)) r.finalReopened = true;
    if (r.review) r.review.isFinal = approvedFroms.has(r.file);
  }
  const reviews: ProjectReviewInfo[] = reviewables
    .filter((r) => r.review && !r.missing)
    .map((r) => ({ file: r.file, rid: r.rid, state: r.review!.state, counts: r.review!.counts, approvedFinal: !!r.review!.approvedFinal, isFinal: !!r.review!.isFinal }));

  const drafts = await readDraftsState(await fsp.realpath(projectAbs)).catch(() => null);
  const finalRequests = Object.fromEntries(Object.entries(drafts?.requests ?? {}).map(([piece, r]) => [piece, {
    state: r.state, file: r.file, at: r.at,
    ...(r.readyFile ? { readyFile: r.readyFile } : {}), ...(r.deliveredFile ? { deliveredFile: r.deliveredFile } : {}), ...(r.cancelledBy ? { cancelledBy: r.cancelledBy } : {}),
  }]));
  return { project, layout: dp.layout ?? DEFAULT_LAYOUT, manifest: dp.manifest, pieces, unclassified, reviews, reviewables, brands: parseBrands(dp.manifest), finalRequests };
}

// ------------------------------------------------------------------ routes ----

export interface ProjectRoutesOptions {
  registry: Registry;
  /** projects root (`--root` / FRAMEBACK_ROOT); undefined = not configured */
  root?: string;
  /** the same summary the review routes use */
  summary: (e: RegistryEntry) => Promise<ReviewSummary>;
  /** BL-169: opens a round folder as a version; set only with `--live-trial` */
  openRound?: (dirAbs: string) => Promise<OpenedRound | RefusedRound>;
}

type ProjectErrorBody = { error: string; code: string };

export function sendError(res: Response, status: number, code: string, error: string): void {
  const body: ProjectErrorBody = { error, code };
  res.status(status).json(body);
}

/**
 * `path` of a request → the indexed project and its real directory, or an error response (returns null). Shared by the
 * project routes and the file routes (files.ts).
 */
export async function resolveProject(index: ProjectIndex | null, res: Response, rel: unknown): Promise<{ dp: DiscoveredProject; abs: string } | null> {
  if (!index) return void sendError(res, 404, "no_root", "no projects root is configured (start with `frameback serve --root <dir>`)"), null;
  if (typeof rel !== "string" || rel === "") return void sendError(res, 400, "invalid_path", "path is required"), null;
  const lex = checkRelPath(rel);
  if (!lex.ok) return void sendError(res, 400, "invalid_path", lex.reason), null;
  const r = await safeResolve(index.root, rel);
  if (!r.ok) {
    const code = r.code === "outside_root" ? "outside_root" : r.status === 404 ? "not_found" : "invalid_path";
    return void sendError(res, r.status, code, r.reason), null;
  }
  const dp = await index.find(lex.rel);
  if (!dp) return void sendError(res, 404, "not_found", "not a project"), null;
  return { dp, abs: r.abs };
}

/** Who is asking. N3 (principals) sets `res.locals.principal`; until then: loopback client = local, else reviewer. */
export function principalOf(req: Request, res: Response): Principal {
  const p = res.locals.principal as Principal | undefined;
  return p ?? (isTrustedLocal(req) ? "local" : "reviewer");
}

const OpenReviewBody = z.object({ path: z.string().min(1).max(4096), file: z.string().min(1).max(4096) });

/** Mounts the project routes on `app`. Must be called before the `/api` catch-all. */
export function mountProjectRoutes(app: Express, opts: ProjectRoutesOptions): { index: ProjectIndex | null; detailOf: (abs: string, dp: DiscoveredProject) => Promise<ProjectDetail> } {
  const { registry } = opts;
  const index = opts.root ? new ProjectIndex(path.resolve(opts.root)) : null;
  const facts = new ReviewFactsCache();
  const guard =
    (action: "projects.read" | "review.open"): RequestHandler =>
    (req, res, next) => {
      res.setHeader("Cache-Control", "no-store");
      if (!can(principalOf(req, res), action)) return sendError(res, 403, "forbidden", "not available for this access");
      next();
    };
  const async_ =
    (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
    (req, res, next) => {
      fn(req, res).catch(next);
    };

  const projectOf = (res: Response, rel: unknown) => resolveProject(index, res, rel);

  app.get(
    "/api/projects",
    guard("projects.read"),
    async_(async (req, res) => {
      const q = typeof req.query.q === "string" ? norm(req.query.q.trim()) : "";
      const cursorRaw = typeof req.query.cursor === "string" ? req.query.cursor : "0";
      if (!/^\d{1,7}$/.test(cursorRaw)) return sendError(res, 400, "invalid_path", "invalid cursor");
      const offset = Number(cursorRaw);

      let projects: ProjectSummary[] = [];
      let truncated = false;
      let rootError: string | null = null;
      let found: DiscoverResult | null = null;
      if (index) {
        found = await index.get();
        truncated = found.truncated;
        rootError = found.rootError;
        const matching = found.projects.filter((p) => !q || norm(p.name).includes(q) || norm(p.path).includes(q));
        const rootReal = await fsp.realpath(index.root).catch(() => index.root);
        const all = await pool(matching, 16, async (dp) => {
          const abs = path.join(rootReal, ...dp.path.split("/"));
          return summarize(abs, dp, await scanProject(abs, dp, !!opts.openRound), facts);
        });
        all.sort((a, b) => (b.activityAt ?? "").localeCompare(a.activityAt ?? "") || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
        projects = all;
      }
      const page = projects.slice(offset, offset + PROJECTS_PAGE);
      const next = offset + PROJECTS_PAGE < projects.length ? String(offset + PROJECTS_PAGE) : null;

      // registered reviews that are not inside any project
      const rootReal = index ? await fsp.realpath(index.root).catch(() => null) : null;
      const inProject = (videoPath: string): boolean => {
        if (!rootReal || !found) return false;
        const rel = path.relative(rootReal, videoPath);
        if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return false;
        const posix = rel.split(path.sep).join("/");
        return found.projects.some((p) => posix.startsWith(`${p.path}/`));
      };
      const other: ProjectsResponse["otherReviews"] = [];
      for (const e of registry.list()) {
        if (inProject(await fsp.realpath(e.videoPath).catch(() => e.videoPath))) continue;
        try {
          const { reviewDir: _dir, ...rest } = await opts.summary(e);
          other.push(rest);
        } catch {
          /* the review vanished */
        }
      }

      const body: ProjectsResponse = {
        root: index ? { configured: true, error: rootError } : { configured: false },
        projects: page,
        truncated,
        total: projects.length,
        cursor: next,
        otherReviews: other,
      };
      res.json(body);
    }),
  );

  app.get(
    "/api/project",
    guard("projects.read"),
    async_(async (req, res) => {
      const found = await projectOf(res, req.query.path);
      if (!found) return;
      await putBackStaged(await fsp.realpath(found.abs)).catch(() => undefined); // EP-009: after a crash, or a "Put Back"
      res.json(await detail(found.abs, found.dp, registry, facts, !!opts.openRound));
    }),
  );

  app.post(
    "/api/project/open-review",
    guard("review.open"),
    express.json({ limit: "64kb" }),
    async_(async (req, res) => {
      const body = OpenReviewBody.safeParse(req.body);
      if (!body.success) return sendError(res, 400, "invalid_path", `${body.error.issues[0]?.path.join(".") || "body"}: ${body.error.issues[0]?.message ?? "invalid"}`);
      const found = await projectOf(res, body.data.path);
      if (!found) return;
      const lex = checkRelPath(body.data.file);
      if (!lex.ok) return sendError(res, 400, "invalid_path", lex.reason);
      const file = await safeResolve(found.abs, body.data.file);
      if (!file.ok && file.status === 404 && (await readFreed(found.abs)).has(path.posix.basename(lex.rel))) {
        // EP-009: its file was moved to the Trash; the comments and the history are here
        const dir = await safeResolve(found.abs, toPosixRel(found.abs, reviewDirForVideo(path.join(found.abs, ...lex.segments))));
        if (dir.ok && (await reviewExists(dir.abs))) {
          const entry = await registry.registerFreed(path.join(path.dirname(path.dirname(dir.abs)), path.posix.basename(lex.rel)), dir.abs);
          const { reviewDir: _dir, ...summary } = await opts.summary(entry);
          return res.json({ ...summary, carried: 0, warnings: [] } satisfies OpenReviewResponse);
        }
      }
      if (!file.ok) {
        const code = file.code === "outside_root" ? "outside_root" : file.status === 404 ? "not_found" : "invalid_path";
        return sendError(res, file.status, code, file.reason);
      }
      // BL-169: a round folder of the showcase, at the very path asked for; the live routes check the rest
      if (opts.openRound && ROUND_FOLDER.test(path.posix.basename(lex.rel)) && toPosixRel(found.abs, file.abs) === lex.rel
        && (await asLiveVersion(found.abs, { rel: lex.rel, name: path.posix.basename(lex.rel), type: "dir", size: null, mtimeMs: 0, cls: classify(lex.rel, { layout: found.dp.layout, template: found.dp.template }) })).round) {
        const got = await opts.openRound(file.abs);
        if (!("entry" in got)) return sendError(res, got.status, got.status === 404 ? "not_found" : "invalid_path", got.problems?.length ? `${got.error}: ${got.problems.join("; ")}` : got.error);
        const { reviewDir: _dir, ...summary } = await opts.summary(got.entry);
        return res.json({ ...summary, carried: got.carried, warnings: got.info.warnings } satisfies OpenReviewResponse);
      }
      // the registry takes only videos the project may review (BL-044 / BL-086, `isReviewableVideo`): current or previous
      // versions by name, plus — in a legacy project — free-named videos directly in the root, edit/ or the deliveries.
      // No symlink anywhere in the path (its real location must be the very path asked for).
      // EP-004 (BL-058): also a current or previous cover/thumb image or post text (`isReviewableAsset`): its asset review
      const layoutOpts = { layout: found.dp.layout, template: found.dp.template };
      if (!(isReviewableVideo(lex.rel, layoutOpts) || isReviewableAsset(lex.rel, layoutOpts)) || toPosixRel(found.abs, file.abs) !== lex.rel) {
        return sendError(res, 400, "invalid_path", "only a video of the project that can be reviewed (a current or previous version, or in a project without template a video in its root, edit/ or deliveries) can be opened for review");
      }
      const st = await fsp.lstat(file.abs);
      if (!st.isFile()) return sendError(res, 400, "invalid_path", "not a file");
      const { entry, prepared } = await registry.register(file.abs);
      const { reviewDir: _dir, ...summary } = await opts.summary(entry);
      const out: OpenReviewResponse = { ...summary, carried: prepared.carried, warnings: redactWarnings(prepared.warnings, !!res.locals.remote) };
      res.json(out);
    }),
  );

  return { index, detailOf: (abs, dp) => detail(abs, dp, registry, facts, !!opts.openRound) };
}
