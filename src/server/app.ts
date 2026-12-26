/** Express app implementing the HTTP contract in src/core/api.ts. */
import { readProjectBrands, withSpeakerWarnings, type ProjectBrands } from "../core/brands.js";
import { promises as fs } from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { ZodError, z } from "zod";
import {
  HumanStatus,
  NewComment,
  COMMENT_LIMITS,
  CommentPatch,
  StoreError,
  ChainAmbiguousError,
  ChainOutsideError,
  resolveChainVideo,
  chainContext,
  readFreed,
  VERSION,
  VideoInfo,
  acceptProposal,
  addThreadMessage,
  windowsToWaveform,
  PEAK_WINDOW_RATE,
  countComments,
  createComment,
  exists,
  fromReview,
  lastSeq,
  listComments,
  withSourceTimes,
  p,
  readComment,
  readPresence,
  readReview,
  checkVideo,
  readTimeline,
  readScript,
  listScriptVersions,
  readScriptVersion,
  deriveAutoScript,
  validateTarget,
  type ScriptTarget,
  reopenReview,
  setHumanStatus,
  setSnapshot,
  submitReview,
  updateCommentHuman,
  updateVideoInfo,
  type CommentRequest,
  type Review,
  type CreateCommentRequest,
  type Health,
  type ReviewBundle,
  type ReviewPresence,
  type ReviewSeenResponse,
  type RegisterReviewResponse,
  type ReviewSummary,
  type Waveform,
  type WhoAmI,
  COVER_ARTIFACTS,
  checkAspect,
  stripRatio,
  sidecarsStatus,
  syncSidecarDisplay,
  reloadSidecars,
  type SidecarsStatus,
  type ReloadSidecarsResult,
} from "../core/index.js";
import { InvalidVideoError, VideoChangedError, VIDEO_EXTENSIONS, splitVersion } from "./prepare.js";
import { redactPaths, redactWarnings } from "./redact.js";
import type { Registry, RegistryEntry } from "./registry.js";
import { DEVICE_COOKIE, framebackHome, type DeviceStore } from "./devices.js";
import { iconHandler } from "./icons.js";
import {
  DEVICE_REMOVED_PAGE,
  deviceLandingPage,
  PAIRING_INVALID_PAGE,
  TOO_MANY_DEVICES_PAGE,
  EXPIRED_PAGE,
  FailureLimiter,
  ownerCookieName,
  TOO_MANY_PAGE,
  UNAUTHORIZED_PAGE,
  cookieValue,
  hostnameOf,
  isTrustedLocal,
  keyMatches,
  ownerLandingPage,
  plainAddress,
  ReviewerGrants,
  grantCookieName,
  grantsFromCookies,
  type ReviewerGrant,
  redirectPathWithoutKey,
  type ShareConfig,
  type ShareLink,
} from "./share.js";
import { can, capabilitiesOf, mayCall, type Principal } from "./capabilities.js";
import { mountAdoptRoutes } from "./adopt.js";
import { mountFileRoutes, sendConfinedFile } from "./files.js";
import { attachmentFile, attachmentKindOf } from "../core/attachments.js";
import { mountFinalRoutes, noteRenderOpened, type FinalOptions } from "./finals.js";
import { mountCleanupRoutes } from "./cleanup.js";
import { mountArchiveRoutes } from "./archive-routes.js";
import type { ArchiveOptions } from "./archive.js";
import { noDisks, type Disks } from "./disks.js";
import { putBackStaged, systemTrash, type Trash } from "./trash.js";
import { mountPackageRoutes } from "./package.js";
import { mountPostTextRoutes } from "./post-text.js";
import { mountBoardRoute } from "./board.js";
import { mountTagsRoute } from "./tags.js";
import { mountPublishRoutes } from "./publish/routes.js";
import { ConnectionStore } from "./publish/connections.js";
import { builtinProviders } from "./publish/provider.js";
import { HistoryTask } from "./publish/history.js";
import { Publisher, type PublisherOptions } from "./publish/publisher.js";
import { mountFolderRoutes } from "./folders.js";
import { mountProjectRoutes, projectRefs, type ProjectIndex } from "./projects.js";
import { mountRequestRoutes, pieceOfReviewDir, projectOfReview, verifyRequestComment } from "./requests.js";
import { applyQueuedCover, mountCoverRoutes, recordCoverChange } from "./cover.js";
import { mountUploadRoutes, type UploadOptions } from "./uploads.js";
import { mountContextRoutes } from "./context.js";
import { streamEvents } from "./sse.js";
import { markSeen } from "./seen.js";
import { mountMulticamRoutes, withoutPeakData } from "./multicam.js";
import { mountLiveRoutes, ROUND_FOLDER, type LiveInfo, type LiveRounds } from "./live.js";
import { mountImageThumbRoute } from "./image-thumb.js";
import { mountOwnerSeenRoute } from "./owner-seen.js";
import { mountReelUsageRoute } from "./reel-usage.js";
import { mountChangesRoute } from "./changes.js";
import { PeakCache } from "./peaks-cache.js";
import { trackPeaks } from "./live-audio.js";
import { AssetHttpError, assertFitsSubject, assetVersions, buildAssetView, isAssetReview, mountAssetRoutes } from "./assets.js";
import { SEQ_HEADER, sendWritten } from "./seq.js";
import { eventForReviewer, isReviewer, reviewForReviewer } from "./reviewer-view.js";

/**
 * BL-101: asking the agent for assets (generate, redo, any request that names an artifact or a review) is an owner /
 * local action; a `--share` reviewer keeps only what they had: "more variants" inside the image-set they were given,
 * with none of the fields Frameback itself sets or checks (`requestId`, `baseVideo`).
 */
function assertRequestAllowed(res: Response, request: CommentRequest | null | undefined): void {
  if (!request || res.locals.principal !== "reviewer") return;
  if (request.kind === "variants" && !request.artifact && !request.reviewId && !request.requestId && !request.baseVideo) return;
  throw new HttpError(403, "asking the agent for assets is not available for this access", "forbidden");
}

/**
 * A reviewer's timeline does not say which live version a render comes from, nor its options or audio tracks: both are
 * the owner's. Nor anything of the source recordings: no muted stretches, and of multicam only what names and colours the
 * speakers in the transcript (no files, clock or times).
 */
function timelineFor<T extends import("../core/schema.js").Timeline | null>(res: Response, timeline: T): T {
  if (res.locals.principal !== "reviewer" || !timeline) return timeline;
  const { renderOf: _renderOf, options: _options, audioTracks: _audioTracks, muted: _muted, multicam, ...theirs } = timeline;
  const speakers = multicam?.speakers.map(({ id, label, color, track }) => ({ id, label, color, track }));
  return (speakers ? { ...theirs, multicam: { speakers } } : theirs) as T;
}

/** BL-165: the brands of the video's project, warning about a persona that is no speaker of the frozen timeline. */
async function brandsForVideo(videoPath: string, timeline: import("../core/schema.js").Timeline | null): Promise<ProjectBrands | null> {
  const root = (await chainContext(videoPath).catch(() => null))?.root;
  const brands = root ? await readProjectBrands(root) : null;
  if (!brands?.brands.length) return brands;
  const ids = new Set<string>(timeline?.multicam?.speakers.map((sp) => sp.id) ?? []);
  for (const t of timeline?.tracks ?? []) for (const it of t.items) if (typeof it.meta?.speaker === "string") ids.add(it.meta.speaker);
  return withSpeakerWarnings(brands, timeline ? ids : null);
}

/**
 * BL-163: an unmute request names a speaker the review knows (a multicam lane or a muted range of its frozen timeline)
 * and a range inside the video.
 */
const UNMUTE_MAX_END = 24 * 3600;

async function assertUnmuteFits(reviewDir: string, review: Review, request: CommentRequest | null | undefined): Promise<void> {
  if (request?.kind !== "unmute") return;
  const tl = await readTimeline(reviewDir);
  const duration = review.video.duration ?? tl?.duration ?? null;
  if (request.scope === "range" && duration != null && (request.end ?? 0) > duration + 0.05) {
    throw new HttpError(400, `unmute: the range ends after the video (${duration.toFixed(2)} s)`, "invalid_request");
  }
  // without a known duration: no video lasts more than a day
  if (request.scope === "range" && !(Number.isFinite(request.end) && (request.end ?? 0) <= UNMUTE_MAX_END)) {
    throw new HttpError(400, "unmute: the range ends too late", "invalid_request");
  }
  if (request.speaker) {
    const known = new Set([...(tl?.multicam?.speakers.map((sp) => sp.id) ?? []), ...(tl?.muted?.map((m) => m.speaker) ?? [])]);
    if (!known.has(request.speaker)) throw new HttpError(400, `unmute: "${request.speaker}" is not a speaker of this video`, "invalid_request");
  }
}

/**
 * BL-105 / BL-163: the cover request of a video and a "do not mute" request are the owner's pending changes. A `--share`
 * reviewer cannot edit, clear, resolve or delete them (they could not create them either: `assertRequestAllowed`).
 */
async function assertNotCoverRequestForReviewer(res: Response, reviewDir: string, id: string): Promise<void> {
  if (res.locals.principal !== "reviewer") return;
  const stored = await readComment(reviewDir, id).catch(() => null);
  if (stored?.request?.kind === "cover") throw new HttpError(403, "the cover of the video is not available for this access", "forbidden");
  if (stored?.request?.kind === "unmute") throw new HttpError(403, "the owner's request not to mute is not available for this access", "forbidden");
}

/** Owner / local: the request must point at real things (its request file, its review, its files): PROTOCOL §10.9. */
async function assertRequestPointers(index: ProjectIndex | null, reviewDir: string, review: Review, request: CommentRequest | null | undefined): Promise<void> {
  if (!request) return;
  const why = await verifyRequestComment(index, reviewDir, review, request);
  if (why) throw new HttpError(400, why, "invalid_request");
}

export interface AppOptions {
  registry: Registry;
  /** BL-118: where multicam / filmstrip thumbnail strips are cached (default `<FRAMEBACK_HOME>/cache/thumbs`) */
  thumbCacheDir?: string;
  /** directory with the built web UI (index.html + assets); undefined => a "build the UI" notice page */
  webDir?: string;
  /** dev mode: the Vite dev server proxies to us, so accept its localhost origin */
  dev?: boolean;
  /** `--share`: untrusted peers may connect, but only with the key (query once, then cookie) and only to review routes */
  share?: ShareConfig;
  /** share links for `/api/share` (trusted local clients only) */
  shareLinks?: (rid?: string) => ShareLink[];
  /** paired devices (BL-065): the user's global registry; a valid `frameback_device` cookie is the owner */
  devices?: DeviceStore;
  /** `$FRAMEBACK_HOME` for the personal app icon (BL-092, `<home>/icon/`); default FRAMEBACK_HOME or ~/.frameback */
  iconHome?: string;
  /** override the share-mode failure limiter (tests) */
  limiter?: FailureLimiter;
  /** projects root (`frameback serve --root`); without it GET /api/projects answers `root.configured: false` */
  root?: string;
  /** resumable uploads to raw/ (N7): `maxUploadBytes` from `--max-upload-gb`; tests inject the rest */
  uploads?: UploadOptions;
  /** "Approve as final" (N9): tests inject free space, link and faults */
  finals?: FinalOptions;
  /** publishing to social networks (BL-132): tests inject the providers, the connections and the times */
  publish?: Partial<PublisherOptions>;
  /** takes the readings of the history of results by itself (BL-152) until it is aborted; without it nothing is asked on its own */
  history?: AbortSignal;
  /** EP-009: where freed files go (tests put a folder in place of the system's Trash) */
  space?: SpaceOptions;
  /** BL-167 trial (`serve --live-trial`): compose a round from a manifest and stream it; off by default. Needs `root` */
  live?: { cacheDir?: string };
}

export interface SpaceOptions {
  trash?: Trash;
  /** the disks a project can be archived on */
  disks?: Disks;
  archive?: ArchiveOptions;
}

const COMMENT_ID = /^c-\d{4,}$/;
const DATA_URL = /^data:image\/jpe?g;base64,/i;
const JSON_LIMIT = "15mb";
const CSP = "frame-ancestors 'none'; default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; object-src 'none'; base-uri 'none'";
/** `--dev`: only the Vite dev server (web/vite.config.ts) may talk to the API cross-origin. */
export const DEV_UI_PORT = 5173;
const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;
const DEV_ORIGIN = new RegExp(`^http://(127\\.0\\.0\\.1|localhost|\\[::1\\]):${DEV_UI_PORT}$`);

class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
  }
}

const RegisterBody = z.object({
  video: z.string().min(1),
  edl: z.string().optional(),
  timeline: z.string().optional(),
  script: z.string().optional(),
  noScript: z.boolean().optional(),
  carry: z.boolean().optional(),
  force: z.boolean().optional(),
});
const StatusBody = z.object({ status: HumanStatus });
const ThreadBody = z.object({
  text: z.string().min(1).max(COMMENT_LIMITS.threadText),
  /** BL-089: the attachment (of an agent message of this thread) the reply is about */
  about: z.object({ path: z.string().min(1).max(1024) }).nullable().optional(),
});
const AcceptProposalBody = z.object({ revision: z.number().int().positive() });
const VideoInfoBody = VideoInfo.omit({ file: true, fingerprint: true }).partial();

type Handler = (req: Request, res: Response) => Promise<unknown> | unknown;
const route = (fn: Handler): RequestHandler => (req, res, next) => {
  Promise.resolve(fn(req, res)).catch(next);
};

export function createApp(opts: AppOptions): express.Express {
  const { registry } = opts;
  const app = express();
  app.disable("x-powered-by");
  // BL-118: one decode per file for every waveform route (limited and timed out in core/probe.ts)
  const peaks = new PeakCache(path.join(opts.thumbCacheDir ? path.dirname(opts.thumbCacheDir) : path.join(framebackHome(), "cache"), "peaks"));

  // Local-only guard: DNS rebinding (foreign Host) and cross-site requests (foreign Origin) never reach a route.
  const share = opts.share;
  app.use((req, _res, next) => {
    const host = req.headers.host ?? "";
    if (!LOCAL_HOST.test(host) && !(share && share.hosts.includes(hostnameOf(host)))) return next(new HttpError(403, "forbidden host"));
    const origin = req.headers.origin;
    if (origin && origin !== `http://${host}` && !(opts.dev && DEV_ORIGIN.test(origin))) {
      return next(new HttpError(403, "forbidden origin"));
    }
    next();
  });
  // BL-092: app icons and the web manifest (icons.ts) are public static assets: answered before the share gate (browsers
  // fetch them without credentials), only from fixed file names, never anything else under FRAMEBACK_HOME.
  const icons = iconHandler({ home: opts.iconHome ?? framebackHome(), webDir: opts.webDir });
  app.use((req, res, next) => {
    // S3 still applies: a socket on an interface we did not choose is refused by the gate below
    if (share && !share.listen.has(plainAddress(req.socket.localAddress))) return next();
    icons(req, res, next);
  });
  // Share mode (see share.ts / SECURITY.md): trusted local clients keep full access; everyone else needs a key. The
  // reviewer key (in review links) reaches only the review routes; the owner key (terminal only) is the `owner`
  // principal of EP-006 §9. Which principal may call which route is decided below by `mayCall` (capabilities.ts).
  if (share) {
    const limiter = opts.limiter ?? new FailureLimiter();
    const ownerName = ownerCookieName(share);
    // M1: reviewer keys are scoped to reviews (share.ts `ReviewerGrants`)
    share.grants ??= new ReviewerGrants(share.key, () => registry.list()[0]?.rid, share.ownerKey ? [share.ownerKey] : []);
    const scoped = share as ShareConfig & { grants: ReviewerGrants };
    const clearOwner = `${ownerName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
    const devices = opts.devices;
    const clearDevice = `${DEVICE_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
    const landingHeaders = (res: Response) => {
      res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'");
      res.setHeader("X-Frame-Options", "DENY");
      res.setHeader("X-Content-Type-Options", "nosniff");
    };
    const gate = async (req: Request, res: Response, next: NextFunction) => {
      // S3: only the addresses we chose to listen on (a socket on any other interface is refused)
      if (!share.listen.has(plainAddress(req.socket.localAddress))) return next(new HttpError(403, "forbidden interface"));
      res.setHeader("Referrer-Policy", "no-referrer");
      if (isTrustedLocal(req)) return next();
      res.locals.remote = true;
      res.setHeader("Cache-Control", "no-store");
      const peer = plainAddress(req.socket.remoteAddress);
      if (limiter.blocked(peer)) return res.status(429).setHeader("Retry-After", "60").type("html").send(TOO_MANY_PAGE);
      // BL-065: pairing link (`/pair?code=`, from `frameback devices pair`). Works whatever the share keys' expiry: the
      // device gets its own credential, valid on every Frameback server of this Mac.
      if (devices && req.method === "GET" && req.path === "/pair") {
        landingHeaders(res);
        const r = await devices.redeem(req.query.code, req.headers["user-agent"]);
        if (!r.ok && r.reason === "too_many") return res.status(409).type("html").send(TOO_MANY_DEVICES_PAGE);
        if (!r.ok) {
          limiter.fail(peer);
          return res.status(410).type("html").send(PAIRING_INVALID_PAGE);
        }
        res.append("Set-Cookie", `${DEVICE_COOKIE}=${r.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${r.maxAgeSeconds}`);
        return res.status(200).type("html").send(deviceLandingPage(r.device.name, r.maxAgeSeconds / 86_400));
      }
      // BL-065: a paired device is the owner (EP-006 §9), checked before the per-process keys and their expiry
      let failed = false;
      const deviceToken = devices ? cookieValue(req.headers.cookie, DEVICE_COOKIE) : undefined;
      let deviceRejected = false;
      if (devices && deviceToken !== undefined) {
        const v = await devices.verify(deviceToken);
        if (v.ok) {
          res.locals.principal = "owner" satisfies Principal;
          res.locals.device = v.device.id;
          return next();
        }
        // revoked, expired or forged: a failed attempt (no unlimited guessing), and cleared so it does not keep failing
        limiter.fail(peer);
        failed = true;
        deviceRejected = true;
        res.append("Set-Cookie", clearDevice);
      }
      if (Date.now() >= share.expiresAt) return res.status(401).type("html").send(deviceRejected ? DEVICE_REMOVED_PAGE : EXPIRED_PAGE);
      const maxAge = () => Math.max(1, Math.floor((share.expiresAt - Date.now()) / 1000));
      // owner link (`?key=<owner key>`): upgrades this browser even if it already holds a reviewer cookie
      if (req.method === "GET" && keyMatches(share.ownerKey, req.query.key)) {
        res.append("Set-Cookie", `${ownerName}=${share.ownerKey}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge()}`);
        landingHeaders(res);
        return res.status(200).type("html").send(ownerLandingPage(redirectPathWithoutKey(req.originalUrl)));
      }
      let principal: Principal | undefined;
      const ownerCookie = cookieValue(req.headers.cookie, ownerName);
      if (ownerCookie !== undefined) {
        if (keyMatches(share.ownerKey, ownerCookie)) principal = "owner";
        else {
          // forged, or left over from an earlier run: counts as a failed attempt (so a reviewer cannot guess the owner
          // key without limit) and is cleared, so a stale cookie does not keep failing
          if (!failed) limiter.fail(peer);
          failed = true;
          res.append("Set-Cookie", clearOwner);
        }
      }
      const held = principal ? [] : grantsFromCookies(scoped, req.headers.cookie);
      if (!principal && held.length) principal = "reviewer";
      if (principal !== "owner" && req.method === "GET" && req.query.key !== undefined) {
        // a reviewer link: adds its grant to this browser (one cookie per grant, so links to several reviews coexist)
        const grant = scoped.grants.byKey(req.query.key);
        if (grant) {
          res.append("Set-Cookie", `${grantCookieName(share, grant)}=${grant.key}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge()}`);
          return res.redirect(302, redirectPathWithoutKey(req.originalUrl));
        }
      }
      if (!principal) {
        if (!failed) limiter.fail(peer); // a bad owner or device cookie was already counted
        return res.status(401).type("html").send(deviceRejected ? DEVICE_REMOVED_PAGE : UNAUTHORIZED_PAGE);
      }
      res.locals.principal = principal;
      if (principal === "reviewer") res.locals.reviewerGrants = held;
      next();
    };
    app.use((req, res, next) => {
      gate(req, res, next).catch(next);
    });
  }
  // EP-006 §9: one capability check before every route. Without --share every client is the trusted local one.
  app.use((req, res, next) => {
    const principal: Principal = res.locals.principal ?? "local";
    res.locals.principal = principal; // route handlers (projects.ts) authorize with the same principal
    if (!mayCall(principal, req.method, req.path)) return next(new HttpError(403, "not available from another computer", "forbidden"));
    next();
  });
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    // the UI is never meant to be framed: a hostile page could clickjack "Process review" or deletes
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Content-Security-Policy", CSP);
    next();
  });

  /** Review ids the request may reach: undefined = every registered review (local, owner); a set for a reviewer (M1). */
  const scopeOf = (res: Response): Set<string> | undefined => {
    if (res.locals.principal !== "reviewer") return undefined;
    const out = new Set<string>();
    for (const g of (res.locals.reviewerGrants ?? []) as ReviewerGrant[]) for (const rid of share!.grants!.scope(g)) out.add(rid);
    return out;
  };
  const isRound = (e: RegistryEntry) => e.videoPath.endsWith(".round");
  /** The registered review of `:rid`, if this principal may reach it. Out of a reviewer's scope = unknown (404, no oracle). */
  const entryOf = (req: Request): RegistryEntry => {
    const rid = String(req.params.rid);
    const entry = registry.get(rid);
    const scope = req.res ? scopeOf(req.res) : new Set<string>();
    // BL-169: live rounds are the owner's: no reviewer reaches one, nor the recordings its sidecar names
    if (!entry || (scope && (!scope.has(rid) || isRound(entry)))) throw new HttpError(404, `unknown review '${rid}'`);
    return entry;
  };
  const commentId = (req: Request): string => {
    const id = String(req.params.id);
    if (!COMMENT_ID.test(id)) throw new HttpError(400, `invalid comment id '${id}'`);
    return id;
  };

  const applyQueuedFor = async (entry: RegistryEntry): Promise<void> => {
    try {
      const review = await readReview(entry.reviewDir);
      if (review.subject && review.subject.kind !== "video") return;
      const where = await projectOfReview(index, entry.reviewDir);
      const piece = where ? pieceOfReviewDir(where.projectReal, where.dp, entry.reviewDir) : null;
      if (!where || !piece) return;
      await applyQueuedCover({ registry, projectReal: where.projectReal, dp: where.dp }, piece);
    } catch {
      /* best effort */
    }
  };

  const summary = async (e: RegistryEntry): Promise<ReviewSummary> => {
    const [review, counts] = await Promise.all([readReview(e.reviewDir), countComments(e.reviewDir)]);
    return {
      rid: e.rid,
      reviewDir: e.reviewDir,
      videoName: path.basename(e.videoPath),
      state: review.state,
      counts: { total: counts.total, pending: counts.pending, prepared: counts.prepared, applied: counts.applied, needs_info: counts.needs_info, reopened: counts.reopened },
    };
  };

  const json = express.json({ limit: JSON_LIMIT });

  // ----------------------------------------------------------------- reviews --

  app.get("/api/health", (_req, res) => {
    // only what is really on here (the version does not tell): never a path or anything of a project (PROTOCOL §9.14.4)
    const supports = rounds ? ["live", "live.approve", "live.options", "live.audio-tracks", "live.track-volume"] : [];
    const health: Health = { app: "frameback", version: VERSION, pid: process.pid, ...(share ? { share: true } : {}), ...(supports.length ? { supports } : {}) };
    res.json(health);
  });

  // I1: who is calling (owner and local; a reviewer's allowlist does not include it, so it answers 403 to them)
  app.get("/api/me", (_req, res) => {
    const principal = res.locals.principal as Principal;
    const me: WhoAmI = { principal, capabilities: capabilitiesOf(principal), root: !!opts.root };
    res.json(me);
  });

  // Links for a later `frameback open --share` that attaches to this server. Trusted local clients only.
  app.get("/api/share", (req, res) => {
    if (!share || !isTrustedLocal(req)) throw new HttpError(404, "not found");
    // a reviewer link is issued for one registered review (M1); without `rid` there is no link, only mode and expiry
    const rid = typeof req.query.rid === "string" && req.query.rid !== "" ? req.query.rid : undefined;
    if (rid !== undefined && !registry.get(rid)) throw new HttpError(404, `unknown review '${rid}'`);
    const links = rid === undefined ? [] : opts.shareLinks?.(rid) ?? [];
    res.json({ links, urls: links.map((l) => l.url), mode: share.mode, expiresAt: new Date(share.expiresAt).toISOString() });
  });

  app.get("/api/reviews", route(async (_req, res) => {
    const scope = scopeOf(res);
    // BL-162: a review that cannot be read (lost review.json, broken JSON) is skipped and reported, not a 500 for all
    const entries = registry.list().filter((e) => !scope || (scope.has(e.rid) && !isRound(e)));
    const settled = await Promise.all(entries.map((e) => summary(e).then((s) => s, (err: unknown) => ({ skipped: e.rid, err }))));
    const list = settled.filter((s): s is ReviewSummary => !("skipped" in s));
    const skipped = settled.flatMap((s) => ("skipped" in s ? [s] : []));
    for (const s of skipped) process.stderr.write(`frameback: review '${s.skipped}' left out of the list, it cannot be read: ${s.err instanceof Error ? s.err.message : String(s.err)}\n`);
    if (skipped.length) res.setHeader("X-Frameback-Skipped", skipped.map((s) => s.skipped).join(","));
    // remote peers never see absolute paths of this machine
    res.json(res.locals.remote ? list.map(({ reviewDir: _dir, ...rest }) => rest) : list);
  }));

  app.post("/api/reviews", json, route(async (req, res) => {
    const body = RegisterBody.parse(req.body);
    // BL-169: `frameback open <…_vNN.round>` attaches here; the same guards as POST /api/live/review
    const folder = path.resolve(body.video);
    if (folder.endsWith(".round") && (await fs.stat(folder).then((st) => st.isDirectory(), () => false))) {
      const real = await fs.realpath(folder);
      const base = opts.root ? await fs.realpath(opts.root) : null;
      if (!base || !real.startsWith(base + path.sep)) return void res.status(404).json({ error: "this server's projects folder does not hold that live version", code: "not_covered" });
      if (!rounds) return void res.status(409).json({ error: "this server does not play live versions: it was started without --live-trial", code: "live_off" });
      const got = await openRound(real);
      if (!("entry" in got)) return void res.status(got.status).json({ error: [got.error, ...(got.problems ?? [])].join(": "), code: "invalid_live_version" });
      const opened: RegisterReviewResponse = { ...(await summary(got.entry)), carried: got.carried, warnings: got.info.warnings };
      return void res.json(opened);
    }
    const { entry, prepared } = await registry.register(body.video, { edlPath: body.edl, timelinePath: body.timeline, scriptPath: body.script, noScript: body.noScript, carry: body.carry, force: body.force });
    const response: RegisterReviewResponse = { ...(await summary(entry)), carried: prepared.carried, warnings: redactWarnings(prepared.warnings, !!res.locals.remote) };
    res.json(response);
  }));

  // BL-169 C1: set by the live routes (opt-in); adds how to play a round version, never for a reviewer
  let liveOf: ((entry: RegistryEntry) => Promise<LiveInfo | null>) | null = null;
  // BL-169: set once the live routes are mounted (only with `--live-trial`)
  let rounds: LiveRounds | null = null;
  app.get("/api/reviews/:rid", route(async (req, res) => {
    const entry = entryOf(req);
    const scope = scopeOf(res);
    // BL-141: the agent may have given the review back from its own process: a cover change queued meanwhile goes in now
    if (res.locals.principal !== "reviewer") await applyQueuedFor(entry);
    await syncSidecarDisplay(entry.reviewDir); // BL-161: lanes and speakers of the sidecar, without "Load it"
    // BL-164: the owner opening the review of a ready full-quality render is what lets it be approved (never a client flag)
    if (can((res.locals.principal as Principal | undefined) ?? "reviewer", "final.approve")) await noteRenderOpened(entry.videoPath);
    const seq = await lastSeq(entry.reviewDir); // before the data: the bundle holds at least every change up to `lastSeq`
    const [review, timeline, script, comments] = await Promise.all([
      readReview(entry.reviewDir),
      readTimeline(entry.reviewDir).then(withoutPeakData).then((t) => timelineFor(res, t)),
      readScript(entry.reviewDir),
      listComments(entry.reviewDir).then((list) => withSourceTimes(entry.reviewDir, list)),
    ]);
    // EP-004 (BL-058): an image-set or post review carries its asset view (variants with URLs, choice, post blocks)
    const asset = isAssetReview(review) ? await buildAssetView(entry.rid, entry.reviewDir, review) : null;
    const bundle: ReviewBundle = {
      rid: entry.rid,
      // the project's brands are not a reviewer's business (they name sponsors and partners)
      brands: asset || scope ? null : await brandsForVideo(entry.videoPath, timeline),
      review: scope ? reviewForReviewer(review) : review,
      videoUrl: `/media/${entry.rid}/video`,
      videoName: path.basename(entry.videoPath),
      timeline,
      script,
      // BL-169: a live version has no file a script could be checked against: only a duration that does not match is news
      scriptStatus: script ? (isRound(entry) && review.script?.status === "unverified" ? "ok" : review.script?.status ?? null) : null,
      comments,
      lastSeq: seq,
      // a reviewer sees only the versions in their scope (not even the names of the others), only the `next` the agent
      // stored (L1) and no `previous` (not theirs)
      versions: (asset ? await assetVersions(entry, registry) : await listVersions(entry, registry, !!rounds && res.locals.principal !== "reviewer")).filter((v) => !scope || v.isCurrent || (v.rid !== null && scope.has(v.rid))),
      next: await chainLink(entry, "next", !!scope),
      previous: scope ? null : await chainLink(entry, "previous"),
      videoStatus: await checkVideo(entry.reviewDir),
      ...(asset ? { asset } : {}),
      freed: await freedInfo(entry),
    };
    const live = res.locals.principal !== "reviewer" && liveOf ? await liveOf(entry) : null;
    if (live) bundle.live = live;
    if (bundle.freed && asset?.kind === "image-set") for (const v of asset.variants) if (v.missing) v.freed = true;
    // BL-109: name ratio vs measured ratio, and a ratio change since the previous version (warnings only)
    if (!asset) bundle.aspect = checkAspect(bundle.videoName, review.video.width, review.video.height, (await chainLink(entry, "previous"))?.name ?? null);
    res.json(bundle);
  }));

  app.get("/api/reviews/:rid/video-status", route(async (req, res) => {
    res.json(await checkVideo(entryOf(req).reviewDir));
  }));

  // BL-119: sidecars that appeared or changed after the review was created (owner and local; capability review.sidecars)
  app.get("/api/reviews/:rid/sidecars", route(async (req, res) => {
    const status: SidecarsStatus = await sidecarsStatus(entryOf(req).reviewDir);
    res.json(status);
  }));

  app.post("/api/reviews/:rid/sidecars/reload", route(async (req, res) => {
    const r: ReloadSidecarsResult = await reloadSidecars(entryOf(req).reviewDir);
    res.json({ ...r, warnings: redactWarnings(r.warnings, !!res.locals.remote) });
  }));

  app.get("/api/reviews/:rid/script-versions", route(async (req, res) => {
    res.json(await listScriptVersions(entryOf(req).reviewDir));
  }));

  app.get("/api/reviews/:rid/script-versions/:vid", route(async (req, res) => {
    const doc = await readScriptVersion(entryOf(req).reviewDir, String(req.params.vid));
    if (!doc) throw new HttpError(404, "unknown script version");
    res.json(doc);
  }));

  // BL-077: is an agent listening and how far it read (from <reviewDir>/.cursors/, read-only; reviewer link included)
  app.get("/api/reviews/:rid/presence", route(async (req, res) => {
    const presence: ReviewPresence = await readPresence(entryOf(req).reviewDir);
    res.json(presence);
  }));

  // BL-123: the owner opened this review (first open only; `.owner.json` next to it). Capability review.open: a reviewer
  // link gets 403 from the middleware (the route is outside its allowlist), so it never marks anything as seen.
  app.post("/api/reviews/:rid/seen", route(async (req, res) => {
    const entry = await registry.refresh(entryOf(req));
    const seen: ReviewSeenResponse = await markSeen(entry.reviewDir);
    res.json(seen);
  }));

  app.get("/api/reviews/:rid/timeline", route(async (req, res) => {
    res.json(timelineFor(res, withoutPeakData(await readTimeline(entryOf(req).reviewDir))));
  }));

  app.post("/api/reviews/:rid/submit", route(async (req, res) => {
    await refuseFreed(entryOf(req));
    await sendWritten(res, entryOf(req).reviewDir, await submitReview(entryOf(req).reviewDir));
  }));

  app.post("/api/reviews/:rid/reopen", route(async (req, res) => {
    const entry = entryOf(req);
    await refuseFreed(entry);
    const reopened = await reopenReview(entry.reviewDir);
    await applyQueuedFor(entry); // BL-105: a cover change queued while the review was sent
    await sendWritten(res, entry.reviewDir, reopened);
  }));

  app.post("/api/reviews/:rid/video-info", json, route(async (req, res) => {
    await sendWritten(res, entryOf(req).reviewDir, await updateVideoInfo(entryOf(req).reviewDir, VideoInfoBody.parse(req.body)));
  }));

  const waveformBuckets = (req: Request) => Math.min(4000, Math.max(50, parseInt(String(req.query.buckets ?? "1000"), 10) || 1000));

  app.get("/api/reviews/:rid/waveform", route(async (req, res) => {
    const entry = entryOf(req);
    if (isAssetReview(await readReview(entry.reviewDir))) throw new HttpError(404, "an asset review has no waveform");
    const audio = isRound(entry) ? await rounds?.audioOf(entry.videoPath) : entry.videoPath;
    const fine = audio ? await peaks.get(audio) : null;
    const waveform = fine ? windowsToWaveform(fine, waveformBuckets(req)) : null;
    if (!waveform) throw new HttpError(404, "waveform unavailable (ffmpeg missing or no audio track)");
    res.json(waveform);
  }));

  // BL-174: the waveform of one audio track of a live version, in seconds of the version
  app.get("/api/reviews/:rid/tracks/:track/waveform", route(async (req, res) => {
    // owner and local only: the capability check already refuses reviewers, this is the second lock
    if (res.locals.principal === "reviewer") throw new HttpError(403, "forbidden");
    const entry = entryOf(req);
    const got = isRound(entry) ? await rounds?.trackOf(entry.videoPath, req.params.track!) : null;
    const fine = got ? await peaks.get(got.track.file, got.track.demux) : null;
    const waveform = got && fine ? windowsToWaveform(trackPeaks(fine, got.track, got.duration, PEAK_WINDOW_RATE), waveformBuckets(req)) : null;
    if (!waveform) throw new HttpError(404, "waveform unavailable (no such audio track, or ffmpeg missing)");
    res.json(waveform);
  }));

  app.get("/api/reviews/:rid/events", (req, res, next) => {
    try {
      const entry = entryOf(req);
      const fromHeader = parseInt(String(req.headers["last-event-id"] ?? ""), 10);
      const fromQuery = parseInt(String(req.query.since ?? ""), 10);
      const since = Math.max(0, Number.isFinite(fromQuery) ? fromQuery : 0, Number.isFinite(fromHeader) ? fromHeader : 0);
      streamEvents(req, res, entry.reviewDir, since, isReviewer(res) ? eventForReviewer : undefined);
    } catch (e) {
      next(e);
    }
  });

  // ---------------------------------------------------------------- comments --

  app.get("/api/reviews/:rid/comments", route(async (req, res) => {
    const { reviewDir } = entryOf(req);
    res.setHeader(SEQ_HEADER, await lastSeq(reviewDir)); // before the data, as in the bundle
    res.setHeader("Cache-Control", "no-store"); // a 304 could pair the list with the seq of an earlier answer
    res.json(await withSourceTimes(reviewDir, await listComments(reviewDir)));
  }));

  app.get("/api/reviews/:rid/comments/:id", route(async (req, res) => {
    const { reviewDir } = entryOf(req);
    res.json((await withSourceTimes(reviewDir, [await readComment(reviewDir, commentId(req))]))[0]);
  }));

  app.post("/api/reviews/:rid/comments", json, route(async (req, res) => {
    const entry = entryOf(req);
    const body = req.body as Partial<CreateCommentRequest>;
    const comment = NewComment.parse(body?.comment);
    const snapshot = decodeSnapshot(body?.snapshotDataUrl);
    const review = await readReview(entry.reviewDir);
    assertRequestAllowed(res, comment.request);
    // EP-004: image/copy targets only in their asset review, the variant / block must exist; `request` image-set only
    await assertFitsSubject(entry.reviewDir, review, comment.anchor, comment.request ?? null);
    await assertRequestPointers(index, entry.reviewDir, review, comment.request);
    await assertUnmuteFits(entry.reviewDir, review, comment.request);
    assertAnchorFits(comment.anchor, review.video.duration);
    if (comment.anchor.target && !isAssetReview(review)) await assertTargetExists(entry.reviewDir, comment.anchor.target);
    await sendWritten(res.status(201), entry.reviewDir, await createComment(entry.reviewDir, comment, { snapshot }));
  }));

  app.patch("/api/reviews/:rid/comments/:id", json, route(async (req, res) => {
    const entry = entryOf(req);
    const id = commentId(req);
    const patch = CommentPatch.parse(req.body);
    const review = await readReview(entry.reviewDir);
    assertRequestAllowed(res, patch.request);
    await assertNotCoverRequestForReviewer(res, entry.reviewDir, id);
    if (patch.anchor) assertAnchorFits(patch.anchor, review.video.duration);
    // same rule as POST: a new or changed target must exist in the frozen script (an unchanged one, e.g. a carried
    // target flagged `missing`, is kept as is)
    const stored = patch.anchor || patch.request !== undefined ? await readComment(entry.reviewDir, id) : null;
    const anchorChanged = !!patch.anchor && JSON.stringify(patch.anchor) !== JSON.stringify(stored?.anchor ?? null);
    const target = patch.anchor?.target;
    const targetChanged = !!target && JSON.stringify(target) !== JSON.stringify(stored?.anchor.target ?? null);
    // EP-004: a changed anchor must fit the subject (an asset review: its variants / post blocks; a video: no image/copy)
    await assertFitsSubject(entry.reviewDir, review, anchorChanged ? patch.anchor : undefined, patch.request);
    await assertRequestPointers(index, entry.reviewDir, review, patch.request);
    await assertUnmuteFits(entry.reviewDir, review, patch.request);
    if (targetChanged && !isAssetReview(review)) await assertTargetExists(entry.reviewDir, target!);
    await sendWritten(res, entry.reviewDir, await updateCommentHuman(entry.reviewDir, id, patch));
  }));

  app.put("/api/reviews/:rid/comments/:id/snapshot", express.raw({ type: "image/jpeg", limit: JSON_LIMIT }), route(async (req, res) => {
    const entry = entryOf(req);
    const id = commentId(req);
    await assertNotCoverRequestForReviewer(res, entry.reviewDir, id);
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) throw new HttpError(400, "expected an image/jpeg body");
    await sendWritten(res, entry.reviewDir, await setSnapshot(entry.reviewDir, id, assertJpeg(req.body)));
  }));

  app.post("/api/reviews/:rid/comments/:id/status", json, route(async (req, res) => {
    const { status } = StatusBody.parse(req.body);
    const entry = entryOf(req);
    await assertNotCoverRequestForReviewer(res, entry.reviewDir, commentId(req));
    await sendWritten(res, entry.reviewDir, await setHumanStatus(entry.reviewDir, commentId(req), status));
  }));

  app.delete("/api/reviews/:rid/comments/:id", route(async (req, res) => {
    const entry = entryOf(req);
    await assertNotCoverRequestForReviewer(res, entry.reviewDir, commentId(req));
    await sendWritten(res, entry.reviewDir, await setHumanStatus(entry.reviewDir, commentId(req), "deleted"));
  }));

  // BL-041: the reviewer accepts the agent's script change proposal (the frozen script never changes)
  app.post("/api/reviews/:rid/comments/:id/accept-proposal", json, route(async (req, res) => {
    const { revision } = AcceptProposalBody.parse(req.body);
    await sendWritten(res, entryOf(req).reviewDir, await acceptProposal(entryOf(req).reviewDir, commentId(req), revision));
  }));

  app.post("/api/reviews/:rid/comments/:id/thread", json, route(async (req, res) => {
    const { text, about } = ThreadBody.parse(req.body);
    await sendWritten(res, entryOf(req).reviewDir, await addThreadMessage(entryOf(req).reviewDir, commentId(req), "human", text, { about: about ?? null }));
  }));

  // ------------------------------------------------------------------- media --

  app.get("/media/:rid/video", route(async (req, res) => {
    const entry = entryOf(req);
    // EP-004: the files of an asset review are served only by /media/:rid/asset/… (extension + magic bytes, confined)
    if (isAssetReview(await readReview(entry.reviewDir))) throw new HttpError(404, "an asset review has no video: use /media/<rid>/asset/<variant>");
    // BL-169 C1: a round version has no file; the owner plays it from its HLS playlist (bundle.live)
    if (await fs.stat(entry.videoPath).then((st) => st.isDirectory(), () => false)) throw new HttpError(404, "a live version has no video file");
    await sendRegisteredFile(res, entry.videoPath);
  }));

  // EP-004 (BL-058): choose a variant; serve variants / the post text of an asset review (reviewer: only in scope)
  mountAssetRoutes(app, {
    entryOf,
    // BL-105: choosing a cover / thumb (owner, local) is a pending change of the piece's video
    onChoice: async (entry, review) => {
      const subject = review.subject;
      if (subject?.kind !== "image-set" || !review.choice || !(COVER_ARTIFACTS as readonly string[]).includes(subject.artifact)) return;
      const where = await projectOfReview(index, entry.reviewDir);
      const piece = where ? pieceOfReviewDir(where.projectReal, where.dp, entry.reviewDir) : null;
      const variant = subject.variants.find((v) => v.id === review.choice!.variant);
      if (!where || !piece || !variant) return; // a cover of another ratio is refused by recordCoverChange
      const stem = path.posix.basename(variant.file.split("\\").join("/")).replace(/\.[a-z0-9]+$/, "");
      await recordCoverChange({ registry, projectReal: where.projectReal, dp: where.dp }, piece, stem);
    },
  });

  app.get("/media/:rid/snapshots/:file", route(async (req, res) => {
    const entry = entryOf(req);
    const m = /^(c-\d{4,})\.jpg$/.exec(String(req.params.file));
    if (!m) throw new HttpError(400, "invalid snapshot name");
    await sendRegisteredFile(res, p.snapshot(entry.reviewDir, m[1]));
  }));

  const attachmentAddress = (req: Request) => {
    const id = commentId(req);
    if (!/^\d{1,4}$/.test(String(req.params.message)) || !/^\d{1,3}$/.test(String(req.params.index))) throw new HttpError(400, "invalid attachment address");
    return { id, message: Number(req.params.message), index: Number(req.params.index) };
  };
  const openAttachment = async (reviewDir: string, at: ReturnType<typeof attachmentAddress>) => {
    const found = await attachmentFile(reviewDir, at.id, at.message, at.index);
    if (!found.ok) throw new HttpError(found.status === 400 ? 404 : found.status, found.status === 403 ? "outside the project" : "not found", found.status === 403 ? "outside_root" : "not_found");
    return found;
  };

  // BL-089: a file the agent attached to a thread message. Addressed by position (comment, message, index), never by a
  // path from the client; the stored path is re-validated now (inside the attachment root, not hidden, no symlink
  // escape) and served with the Files content policy. A reviewer reaches only the reviews in their scope (entryOf: 404).
  app.get("/media/:rid/attachments/:id/:message/:index", route(async (req, res) => {
    const entry = entryOf(req);
    const address = attachmentAddress(req);
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (!res.getHeader("Cache-Control")) res.setHeader("Cache-Control", "private, no-cache");
    const found = await openAttachment(entry.reviewDir, address);
    await sendConfinedFile(req, res, found.root, found.abs, path.basename(found.rel));
  }));

  // BL-125: the peaks of an attached audio file. Same address and checks as its bytes; decoded through the shared cache
  // (global limit, timeout, one decode per file). Audio by file name only: the kind stored by the agent starts no decode.
  app.get("/api/reviews/:rid/comments/:id/attachments/:message/:index/waveform", route(async (req, res) => {
    const found = await openAttachment(entryOf(req).reviewDir, attachmentAddress(req));
    const fine = attachmentKindOf(found.rel) === "audio" ? await peaks.get(found.abs) : null;
    const waveform = fine ? windowsToWaveform(fine, waveformBuckets(req)) : null;
    if (!waveform) throw new HttpError(404, "waveform unavailable (not an audio file, or ffmpeg missing)");
    res.json(waveform);
  }));

  for (const direction of ["next", "previous"] as const) {
    app.get(`/media/:rid/${direction}`, route(async (req, res) => {
      // BL-094: refresh a stale entry (video + review archived after it was registered) before resolving; applies to reviewers too (storedOnly still holds)
      const entry = await registry.refresh(entryOf(req));
      const reviewer = res.locals.principal === "reviewer";
      // BL-074: a dead stored link is re-resolved by name inside the project (and persisted for `next`), for the local
      // client and the owner. A reviewer only follows the `nextVideo` the agent stored (L1): never a name-based guess.
      const found = await resolveChainVideo(entry.reviewDir, direction, { storedOnly: reviewer });
      if (!found) throw new HttpError(404, `no ${direction} version yet`);
      let other: RegistryEntry;
      if (found.abs.endsWith(".round")) {
        // BL-169: a live version is the owner's and is opened by its own route (its comments are carried there)
        const got = reviewer || !rounds ? null : await openRound(found.abs);
        if (!got || !("entry" in got)) throw new HttpError(got ? got.status : 404, got ? got.error : `no ${direction} version yet`);
        other = got.entry;
      } else other = (await registry.register(found.abs, { carryFrom: direction === "next" ? entry.reviewDir : undefined })).entry;
      // M1: the delivered next version joins the scope of the reviewer keys that reached this review, nothing else
      if (reviewer) share!.grants!.extend(res.locals.reviewerGrants ?? [], entry.rid, other.rid);
      res.redirect(302, `/?r=${encodeURIComponent(other.rid)}`);
    }));
  }

  // ---------------------------------------------------------------- projects --

  const { index, detailOf } = mountProjectRoutes(app, {
    registry, root: opts.root, summary,
    ...(opts.live && opts.root ? { openRound: (abs: string) => openRound(abs) } : {}),
  });
  // BL-105: a cover change queued while the video review was sent / processing becomes its ONE comment as soon as the piece's
  // current video review opens or is back to `reviewing`. It only adds a comment: it never generates or sends anything.
  registry.afterRegister = (entry) => applyQueuedFor(entry);
  const uploads = mountUploadRoutes(app, { ...opts.uploads, index });
  mountContextRoutes(app, { index });
  mountFileRoutes(app, { index, registry });
  const publisher = new Publisher({ connections: new ConnectionStore(), providers: builtinProviders(), ...opts.publish });
  mountFinalRoutes(app, {
    ...opts.finals,
    live: !!opts.live,
    index,
    // BL-105: approving a cover / thumb as final is a pending change of the piece's video too (best effort)
    afterApprove: async ({ abs, dp, piece, artifact, from }) => {
      const stem = path.posix.basename(from).replace(/\.[a-z0-9]+$/, "");
      await recordCoverChange({ registry, projectReal: await fs.realpath(abs), dp }, piece, stem);
    },
    afterReopen: async (videoAbs) => {
      const entry = registry.byVideo(videoAbs);
      if (entry) await applyQueuedFor(entry);
    },
    scheduledOf: (project, piece) => publisher.scheduledOf(project, piece),
  });
  mountPostTextRoutes(app, { entryOf, index, registry });
  mountCoverRoutes(app, { index, registry });
  mountMulticamRoutes(app, { entryOf, cacheDir: opts.thumbCacheDir ?? path.join(framebackHome(), "cache", "thumbs"), peaks });
  mountImageThumbRoute(app, { index, cacheDir: opts.thumbCacheDir ?? path.join(framebackHome(), "cache", "thumbs") });
  mountOwnerSeenRoute(app, { index });
  mountReelUsageRoute(app, { entryOf, index, registry });
  mountChangesRoute(app, { entryOf });
  mountPackageRoutes(app, { index, registry });
  mountPublishRoutes(app, { publisher, index });
  if (index && opts.history) new HistoryTask(publisher, () => projectRefs(index), opts.publish?.now).start(opts.history);
  if (index) void putBackAll(index); // EP-009: what a crash left half way, without waiting for someone to open the project
  const space = { index, publisher, uploads, trash: opts.space?.trash ?? systemTrash };
  const { archiving } = mountArchiveRoutes(app, { ...space, disks: opts.space?.disks ?? noDisks, archive: opts.space?.archive });
  mountCleanupRoutes(app, { ...space, archiving });
  mountTagsRoute(app, { index });
  mountBoardRoute(app, { index, detailOf, publisher });
  mountAdoptRoutes(app, { index, registry });
  mountFolderRoutes(app, { index });
  mountRequestRoutes(app, { index, registry });
  const openRound = async (abs: string) => rounds!.open(path.relative(await fs.realpath(opts.root!), abs).split(path.sep).join("/"));
  if (opts.live && opts.root) {
    const engine = mountLiveRoutes(app, { registry, onBundle: (fn) => (liveOf = fn), onRounds: (r) => (rounds = r), root: opts.root, cacheDir: opts.live.cacheDir ?? path.join(opts.thumbCacheDir ? path.dirname(opts.thumbCacheDir) : path.join(framebackHome(), "cache"), "live") });
    // the server calls it when it stops: no encoder outlives it
    app.locals.closeLive = () => engine.close();
  }

  // --------------------------------------------------------------- static UI --

  app.use("/api", (_req, _res, next) => next(new HttpError(404, "not found")));
  app.use("/media", (_req, _res, next) => next(new HttpError(404, "not found")));
  if (opts.webDir) {
    const webDir = opts.webDir;
    // BL-161: after an update the browser must take the new page. index.html is revalidated every time; the files
    // under assets/ carry a content hash in their name, so they never change. In share mode remote peers keep no-store.
    const assetsDir = path.join(webDir, "assets") + path.sep;
    const cacheOf = (res: Response, file: string) =>
      String(res.getHeader("Cache-Control") ?? (file.startsWith(assetsDir) ? "public, max-age=31536000, immutable" : "no-cache"));
    app.use(express.static(webDir, { index: false, cacheControl: false, setHeaders: (res, file) => res.setHeader("Cache-Control", cacheOf(res as unknown as Response, file)) }));
    app.get("*", (_req, res) => res.sendFile(path.join(webDir, "index.html"), { headers: { "Cache-Control": cacheOf(res, "") } }));
  } else {
    app.get("*", (_req, res) => {
      res
        .status(200)
        .type("html")
        .send(
          "<!doctype html><meta charset=utf-8><title>Frameback</title>" +
            "<body style=\"font:16px system-ui;max-width:40rem;margin:4rem auto;padding:0 1rem\">" +
            "<h1>Frameback</h1><p>The web UI is not built. Run <code>npm run build:web</code> and reload.</p>",
        );
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const { status, body } = toHttpError(err);
    if (res.locals.remote) body.error = redactPaths(body.error);
    if (status >= 500) process.stderr.write(`frameback: ${err instanceof Error ? err.stack : String(err)}\n`);
    if (res.headersSent) return res.end();
    const headers = (err as { headers?: Record<string, string> })?.headers;
    if (status < 500 && headers) for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.status(status).json(body);
  });

  return app;
}

// ----------------------------------------------------------------- helpers ----

async function putBackAll(index: ProjectIndex): Promise<void> {
  try {
    const root = await fs.realpath(index.root);
    for (const p of (await index.get()).projects) await putBackStaged(path.join(root, ...p.path.split("/"))).catch(() => undefined);
  } catch {
    /* no root yet: opening a project does it too */
  }
}

function toHttpError(err: unknown): { status: number; body: { error: string; code?: string; candidates?: string[] } } {
  if (err instanceof ChainAmbiguousError) return { status: 409, body: { error: `several files fit the ${err.direction} version; pick one by hand`, code: "ambiguous", candidates: err.candidates } };
  if (err instanceof ChainOutsideError) return { status: 403, body: { error: err.message, code: "outside_root" } };
  if (err instanceof HttpError) return { status: err.status, body: err.code ? { error: err.message, code: err.code } : { error: err.message } };
  if (err instanceof AssetHttpError) return { status: err.status, body: { error: err.message, code: err.code } };
  if (err instanceof StoreError) {
    const status = err.code === "not_found" ? 404 : err.code === "conflict" ? 409 : 400;
    return { status, body: { error: err.message, code: err.code } };
  }
  if (err instanceof VideoChangedError) return { status: 409, body: { error: err.message, code: "video_changed" } };
  if (err instanceof InvalidVideoError) return { status: 400, body: { error: err.message, code: "invalid" } };
  if (err instanceof ZodError) {
    const issue = err.issues[0];
    return { status: 400, body: { error: `${issue.path.join(".") || "body"}: ${issue.message}`, code: "invalid" } };
  }
  const fsError = err as NodeJS.ErrnoException;
  if (fsError?.code === "ENOENT" && fsError.path) return { status: 400, body: { error: `file not found: ${fsError.path}`, code: "invalid" } };
  const bodyParserError = err as { status?: number; type?: string; message?: string };
  // errors from express/send carry a 4xx status (416 range not satisfiable, 412, 404...)
  if (bodyParserError?.status && bodyParserError.status >= 400 && bodyParserError.status < 500) {
    return { status: bodyParserError.status, body: { error: bodyParserError.message ?? "bad request" } };
  }
  return { status: 500, body: { error: "internal error" } };
}

export { redactPaths };

function decodeSnapshot(dataUrl: string | null | undefined): Buffer | null {
  if (dataUrl == null || dataUrl === "") return null;
  if (typeof dataUrl !== "string" || !DATA_URL.test(dataUrl)) {
    throw new HttpError(400, "snapshotDataUrl must be a data:image/jpeg;base64 URL");
  }
  const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 === 1) throw new HttpError(400, "snapshotDataUrl is not valid base64");
  return assertJpeg(Buffer.from(b64, "base64"));
}

function assertJpeg(buf: Buffer): Buffer {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) throw new HttpError(400, "snapshot is not a JPEG image");
  return buf;
}

/** Reject anchors that cannot exist in the video: times past the end, regions outside the frame. */
function assertAnchorFits(anchor: NewComment["anchor"], duration: number | null | undefined): void {
  const t = anchor.time;
  if (t && duration != null && duration > 0) {
    const limit = duration + 0.5;
    if (t.start > limit || (t.end != null && t.end > limit)) {
      throw new HttpError(400, `anchor time ${t.end != null ? Math.max(t.start, t.end) : t.start}s is past the end of the video (${duration.toFixed(2)}s)`);
    }
  }
  const r = anchor.region;
  if (r && r.shape === "rect" && (r.x + r.w > 1.0001 || r.y + r.h > 1.0001)) {
    throw new HttpError(400, "region extends outside the frame (x+w and y+h must be <= 1)");
  }
}

/** The target must exist in the review's frozen script (or, without one, in the auto-script the UI derives). */
async function assertTargetExists(reviewDir: string, target: ScriptTarget): Promise<void> {
  const script = (await readScript(reviewDir)) ?? deriveAutoScript(await readTimeline(reviewDir));
  if (!script) throw new HttpError(400, "this review has no script, so a script target cannot be used", "invalid_target");
  const problem = validateTarget(script, target);
  if (problem) throw new HttpError(400, problem, "invalid_target");
}

async function sendRegisteredFile(res: Response, file: string): Promise<void> {
  if (!(await exists(file))) throw new HttpError(404, "file not found");
  await new Promise<void>((resolve, reject) => {
    // Range requests, ETag and content types are handled by express/send; dotfiles allowed (project dirs may start with '.')
    const cacheControl = String(res.getHeader("Cache-Control") ?? "no-cache"); // share mode sets no-store for remotes
    res.sendFile(file, { dotfiles: "allow", headers: { "Cache-Control": cacheControl } }, (err) => {
      if (err && !res.headersSent) reject(err);
      else resolve();
    });
  });
}

/** EP-009: no new round starts from a version whose file is not here: the agent could not see it. */
async function refuseFreed(entry: RegistryEntry): Promise<void> {
  if (await freedInfo(entry)) throw new HttpError(409, "the file of this version was removed to free up space: send your comments on a newer version", "file_freed");
}

/** EP-009: the file of this review is missing because the owner freed its space. */
async function freedInfo(entry: RegistryEntry): Promise<ReviewBundle["freed"]> {
  if (await fs.lstat(entry.videoPath).catch(() => null)) return null;
  const root = (await chainContext(entry.videoPath))?.root;
  const f = root ? (await readFreed(root)).get(path.basename(entry.videoPath)) : undefined;
  return f ? { at: f.at, by: f.by } : null;
}

async function chainLink(entry: RegistryEntry, direction: "next" | "previous", storedOnly = false): Promise<{ name: string; url: string } | null> {
  try {
    const found = await resolveChainVideo(entry.reviewDir, direction, { storedOnly });
    // a reviewer never learns of a live version
    return found && !(storedOnly && found.abs.endsWith(".round")) ? { name: path.basename(found.abs), url: `/media/${entry.rid}/${direction}` } : null;
  } catch {
    return null; // ambiguous or outside the project: the media route answers with the reason
  }
}

/** Sibling versions of the video (`<base>_v<N>.<ext>` in the same directory), oldest first. */
async function listVersions(entry: RegistryEntry, registry: Registry, live: boolean): Promise<ReviewBundle["versions"]> {
  const dir = path.dirname(entry.videoPath);
  const currentName = path.basename(entry.videoPath);
  const currentStem = path.basename(currentName, path.extname(currentName));
  // BL-109: the ratio is not part of the series (`…_reel_v03` → `…_reel_9x16_v04`)
  const baseOf = (stem: string) => { const v = splitVersion(stem); return v ? { base: stripRatio(v.base), n: v.n } : null; };
  const base = baseOf(currentStem)?.base ?? currentStem;
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  if (!names.includes(currentName)) names.push(currentName); // EP-009: its file was freed; it is still the one open
  const found = names
    .map((name) => ({ name, stem: path.basename(name, path.extname(name)), ext: path.extname(name).toLowerCase() }))
    // BL-169: a round folder is one more version of the piece (the owner's, with `--live-trial`)
    .filter((f) => (VIDEO_EXTENSIONS as readonly string[]).includes(f.ext) || (live && ROUND_FOLDER.test(f.name)))
    .map((f) => ({ ...f, n: f.stem === base ? 0 : baseOf(f.stem)?.base === base ? baseOf(f.stem)!.n : -1 }))
    .filter((f) => f.n >= 0 || f.name === currentName)
    .sort((a, b) => a.n - b.n || a.name.localeCompare(b.name));
  return found.map((f) => ({
    name: f.name,
    rid: registry.byVideo(path.join(dir, f.name))?.rid ?? null,
    isCurrent: f.name === currentName,
  }));
}
