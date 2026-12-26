/**
 * Capabilities as pure code (EP-006 §9): `can(principal, action)`. The matrix is the contract in src/core/api.ts
 * (CAPABILITY_MATRIX), shared with the UI. `routeAction` maps each HTTP route to one action and `mayCall` is what the
 * app middleware checks before any route runs (N3); the reviewer allowlist of share.ts (`remoteAllowed`) stays as is
 * and is checked in addition.
 *
 * Default: deny. Unknown principals, unknown actions and prototype keys are denied; a route without an action is
 * denied to every remote principal (owner, reviewer).
 */
import { CAPABILITY_ACTIONS, CAPABILITY_MATRIX, PRINCIPALS, type CapabilityAction, type Principal } from "../core/api.js";
import { remoteAllowed } from "./share.js";

export { CAPABILITY_ACTIONS, CAPABILITY_MATRIX, PRINCIPALS };
export type { CapabilityAction, Principal };

export function isPrincipal(v: unknown): v is Principal {
  return typeof v === "string" && (PRINCIPALS as readonly string[]).includes(v);
}

export function isCapabilityAction(v: unknown): v is CapabilityAction {
  return typeof v === "string" && (CAPABILITY_ACTIONS as readonly string[]).includes(v);
}

/** May `principal` perform `action`? Total function: anything unexpected → false. */
export function can(principal: unknown, action: unknown): boolean {
  if (!isPrincipal(principal) || !isCapabilityAction(action)) return false;
  return CAPABILITY_MATRIX[action][principal] === true;
}

/** Every action `principal` may perform (for GET /api/me). */
export function capabilitiesOf(principal: unknown): CapabilityAction[] {
  return CAPABILITY_ACTIONS.filter((a) => can(principal, a));
}

// ------------------------------------------------------------- route -> action --

const SEG = "[^/]+";
/**
 * Routes outside the review allowlist, with their action. Project routes are the contract of src/core/api.ts (some land
 * in later slices: until then they answer 404 after passing this check). Order matters only for readability: the
 * patterns do not overlap.
 */
const ROUTES: [methods: string[], path: RegExp, action: CapabilityAction][] = [
  // local-only server functions
  [["POST"], /^\/api\/reviews\/?$/, "review.register"],
  [["POST"], new RegExp(`^/api/reviews/${SEG}/video-info/?$`), "review.video-info"],
  [["GET"], /^\/api\/share\/?$/, "share.links"],
  [["GET"], /^\/api\/health\/?$/, "health"],
  // review routes outside the reviewer allowlist (I1): the owner and the local client only. `previous` walks back by
  // name; `/api/me` answers who is calling (a reviewer gets 403: their allowlist is unchanged, the UI reads it as such)
  [["GET"], new RegExp(`^/media/${SEG}/previous/?$`), "review"],
  [["GET"], /^\/api\/me\/?$/, "review"],
  // BL-118: the source recordings of the multicam lanes (files, waveforms, thumbnail strips): never a reviewer
  [["GET"], new RegExp(`^/api/reviews/${SEG}/multicam/${SEG}/waveform/?$`), "review"],
  [["GET"], new RegExp(`^/media/${SEG}/multicam/${SEG}/${SEG}/?$`), "review"],
  [["GET"], new RegExp(`^/media/${SEG}/thumbs/${SEG}/${SEG}/${SEG}/?$`), "review"],
  // BL-168: what changed since the previous version (it reads the previous version, which a reviewer never sees)
  [["GET"], new RegExp(`^/api/reviews/${SEG}/changes/?$`), "review.open"],
  // projects and files (EP-006 N2/N6)
  [["GET"], /^\/api\/projects\/?$/, "projects.read"],
  [["GET"], /^\/api\/project\/?$/, "projects.read"],
  [["POST"], /^\/api\/project\/open-review\/?$/, "review.open"],
  // BL-174: the waveform of an audio track of a live version is the owner's
  [["GET"], new RegExp(`^/api/reviews/${SEG}/tracks/${SEG}/waveform/?$`), "review.open"],
  // BL-170: the checkboxes of a live version are the owner's
  [["POST"], new RegExp(`^/api/reviews/${SEG}/options/?$`), "review.open"],
  // BL-176: and so is the volume of its audio tracks
  [["POST"], new RegExp(`^/api/reviews/${SEG}/volumes/?$`), "review.open"],
  [["GET"], /^\/api\/project\/files\/?$/, "files.read"],
  [["GET"], /^\/media\/project\/file\/?$/, "files.read"],
  // BL-136: small pictures of covers for the Review list; what the owner saw or settled there (owner and local only)
  [["GET"], /^\/media\/project\/thumb\/?$/, "files.read"],
  [["POST"], /^\/api\/project\/seen\/?$/, "review.open"],
  // BL-149: the tags the owner settles for a piece
  [["POST"], /^\/api\/project\/tags\/?$/, "review.open"],
  // resumable upload to raw/ (N7); DELETE aborts the caller's own session (removes only its `.part`)
  [["POST"], /^\/api\/project\/uploads\/?$/, "upload.raw"],
  [["GET", "PUT", "DELETE"], new RegExp(`^/api/uploads/${SEG}/?$`), "upload.raw"],
  // context for the agent (EP-005 R4): notes and links into contexto/ (uploads to contexto/ use the routes above)
  [["POST"], /^\/api\/project\/context\/?$/, "context.write"],
  // approve as final (N9)
  [["POST"], /^\/api\/project\/final\/?$/, "final.approve"],
  // reopen the approved final for changes, and the undo (BL-127): whoever may approve may reopen
  [["POST"], /^\/api\/project\/final\/(reopen|keep)\/?$/, "final.approve"],
  // publishing package of a piece (EP-004 P5): status per element and the zip of its finals
  [["GET"], /^\/api\/project\/package\/?$/, "publish.package"],
  [["GET"], /^\/media\/project\/package\/?$/, "publish.package"],
  // publish to social networks (EP-008, BL-132): connections, accounts, records and every action; never a reviewer
  [["GET"], /^\/api\/publish(\/accounts|\/history\.csv)?\/?$/, "publish.social"],
  [["GET", "POST"], /^\/api\/project\/publish\/?$/, "publish.social"],
  [["PUT"], /^\/api\/project\/publish\/settings\/?$/, "publish.social"],
  [["POST"], /^\/api\/project\/publish\/(validate|refresh|cancel|retry|close|metrics|link|unlink)\/?$/, "publish.social"],
  [["GET"], /^\/api\/project\/publish\/(posts|history)\/?$/, "publish.social"],
  // the dashboard (EP-010): every project's videos with what they have published; never a reviewer
  [["GET"], /^\/api\/board\/?$/, "publish.social"],
  [["POST"], /^\/api\/board\/metrics\/?$/, "publish.social"],
  // adopt the template (N10/N11): plan for owner and local, apply/undo local only
  [["POST"], /^\/api\/project\/adopt\/plan\/?$/, "adopt.plan"],
  [["POST"], /^\/api\/project\/adopt\/apply\/?$/, "adopt.apply"],
  [["POST"], /^\/api\/project\/adopt\/undo\/?$/, "adopt.undo"],
  // create a project from the phone (EP-005 R3): folder picker (read), new folder, new project
  [["GET"], /^\/api\/folders\/?$/, "projects.read"],
  [["POST"], /^\/api\/folders\/?$/, "folder.create"],
  [["POST"], /^\/api\/projects\/?$/, "project.create"],
  // requests to the agent by file (EP-005 R5): write one request file; read the requests and their state
  [["POST"], /^\/api\/project\/requests\/?$/, "request.create"],
  // the video should carry this cover (BL-105): one general comment on the piece's current video review
  [["POST"], /^\/api\/project\/cover\/?$/, "request.create"],
  [["GET"], /^\/api\/project\/requests\/?$/, "projects.read"],
  // late or changed sidecars of a review (BL-119): see them and load them (re-freeze + re-anchor), owner and local only
  [["GET"], new RegExp(`^/api/reviews/${SEG}/sidecars/?$`), "review.sidecars"],
  [["POST"], new RegExp(`^/api/reviews/${SEG}/sidecars/reload/?$`), "review.sidecars"],
  // BL-137: edit the post text (creates its next version); owner and local only
  [["GET", "POST"], new RegExp(`^/api/reviews/${SEG}/post-text/?$`), "post.edit"],
  // EP-009: free space; never a reviewer, never over MCP or the CLI (server/space-guard.ts)
  [["GET", "POST"], /^\/api\/project\/cleanup\/?$/, "space.manage"],
  [["GET"], /^\/api\/project\/archive(\/(parts|copies))?\/?$/, "space.manage"],
  [["POST"], /^\/api\/project\/archive\/(start|resume|cancel)\/?$/, "space.manage"],
  [["GET", "POST"], /^\/api\/project\/archive\/release\/?$/, "space.manage"],
  [["GET"], /^\/api\/archive\/disks\/?$/, "space.manage"],
  [["GET", "POST"], /^\/api\/archive\/folders\/?$/, "space.manage"],
  // BL-123: the owner's first open of a review (seenAt); owner and local only, never a reviewer
  [["POST"], new RegExp(`^/api/reviews/${SEG}/seen/?$`), "review.open"],
  // BL-126: stretches of a long video used by other pieces; it names other pieces, so never a reviewer
  [["GET"], new RegExp(`^/api/reviews/${SEG}/reel-usage/?$`), "projects.read"],
  // BL-167 trial: a live round composed on this Mac (only with `serve --live-trial`); owner and local only
  [["GET"], /^\/api\/live(\/changes)?\/?$/, "files.read"],
  [["GET"], /^\/live(\/app\.js)?\/?$/i, "files.read"],
  // BL-169 C1: a round folder opened as a version of the normal review page (owner and local only)
  [["POST"], /^\/api\/live\/review\/?$/, "files.read"],
  [["GET"], /^\/media\/live\/[a-f0-9]{24}\/[a-f0-9]{16}\/(index\.m3u8|\d{1,5}\.(ts|mp4))$/, "files.read"],
];

/**
 * The capability action of an HTTP route, or undefined when the route is not mapped (denied to remote principals).
 * Everything in the reviewer allowlist of share.ts (review routes and the web UI's static GETs) is `review`.
 */
export function routeAction(method: string, path: string): CapabilityAction | undefined {
  const m = method === "HEAD" ? "GET" : method.toUpperCase();
  if (remoteAllowed(m, path)) return "review";
  for (const [methods, re, action] of ROUTES) if (methods.includes(m) && re.test(path)) return action;
  return undefined;
}

/**
 * May `principal` call `method path`? The single check the app runs before every route.
 * - reviewer: the share.ts allowlist (unchanged) AND `can(reviewer, action)`.
 * - owner: `can(owner, action)`; an unmapped route is denied.
 * - local (the trusted local client): denied only what the matrix denies to it; an unmapped route keeps today's
 *   behaviour (allowed), so routes added later do not break the local UI and agent.
 * - anything else: denied.
 */
export function mayCall(principal: unknown, method: string, path: string): boolean {
  if (!isPrincipal(principal)) return false;
  const action = routeAction(method, path);
  if (principal === "local") return action === undefined || can("local", action);
  if (principal === "reviewer" && !remoteAllowed(method, path)) return false;
  return action !== undefined && can(principal, action);
}
