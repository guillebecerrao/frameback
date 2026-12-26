/**
 * Pure helpers of "Ask the agent" in Publish (BL-101, PROTOCOL §10.9, §11): build the ask, say how it travels, read its
 * state back. The request FILE in contexto/pedidos/ is always written and is the source of truth (stable `requestId`,
 * state in `<requestId>.status.json`); when an agent is listening, a request-comment with the same id is added as a live
 * notice. Frameback never generates anything; the text the user types is untrusted data for the agent.
 */
import { unmuteText } from "./muted";
import type { AgentRequestView, PackageElement, PackageElementKey, ReviewPresence } from "@core/api";
import type { CommentRequest, ReviewState } from "@core/schema";
import { clampCount, VARIANTS_DEFAULT } from "./coverReview";

export type AskKind = "generate" | "variants" | "redo";
export type AskArtifact = Exclude<PackageElementKey, "video" | "subtitles">;
export const ASK_ARTIFACTS: readonly AskArtifact[] = ["cover-9x16", "cover-4x5", "thumb-16x9", "post"];
export const isAskArtifact = (k: PackageElementKey): k is AskArtifact => (ASK_ARTIFACTS as readonly string[]).includes(k);

export const ASK_KIND_LABEL: Record<AskKind, string> = { generate: "Generate", variants: "Variants", redo: "Redo" };
export const ASK_KINDS: readonly AskKind[] = ["generate", "variants", "redo"];
const ARTIFACT_NAME: Record<AskArtifact, string> = { "cover-9x16": "cover 9:16", "cover-4x5": "cover 4:5", "thumb-16x9": "thumb 16:9", post: "post text" };
export const artifactName = (a: string): string => ARTIFACT_NAME[a as AskArtifact] ?? a;

export interface AskForm {
  kind: AskKind;
  artifact: AskArtifact;
  count: number;
  /** redo: "scratch" or on top of `basedOn` */
  from: "scratch" | "version";
  /** full stem of the file to build on / start the variants from; "" = the agent decides (variants) */
  basedOn: string;
  /** apply the comments of the artifact's current review */
  reviewId: string | null;
}

/** What the artifact has today: its produced files' stems (one per variant of the current version). */
export interface AskBase {
  /** variant letter → full stem of its file, current version */
  stems: { variant: string; stem: string }[];
}

const stripExt = (n: string) => n.replace(/\.[A-Za-z0-9]+$/, "");
/**
 * Full stem of variant `letter` of the current version, from the name of any file of that version
 * (`<base>_cover-9x16_a_v03.jpg` → `<base>_cover-9x16_b_v03`; a lone file `<base>_thumb-16x9_v02.jpg` is variant a).
 */
export function variantStem(fileName: string, letter: string): string {
  const stem = stripExt(fileName);
  const m = /^(.*?)(?:_[a-z])?(_v\d{2,})$/.exec(stem);
  if (!m) return stem;
  return letter === "a" && !/_[a-z]_v\d{2,}$/.test(stem) ? stem : `${m[1]}_${letter}${m[2]}`;
}

export function askBase(el: Pick<PackageElement, "key" | "version" | "status" | "file" | "variants">): AskBase {
  if (el.status === "missing" || el.version == null || !el.file) return { stems: [] };
  if (el.key === "post") return { stems: [{ variant: "", stem: stripExt(el.file.name) }] };
  const letters = el.variants?.length ? el.variants : ["a"];
  return { stems: letters.map((v) => ({ variant: v, stem: variantStem(el.file!.name, v) })) };
}

export function initialForm(el: Pick<PackageElement, "key" | "version" | "status">): AskForm {
  const produced = el.status !== "missing" && el.version != null;
  return { kind: produced ? "variants" : "generate", artifact: el.key as AskArtifact, count: VARIANTS_DEFAULT, from: "scratch", basedOn: "", reviewId: null };
}

/** The structured ask (same object as `Comment.request`, §10.5). Throws when the form cannot be an ask. */
/** The asks Publish can make (BL-101); `cover` (BL-105) is not one of them: it comes from choosing a cover. */
export type AssetAsk = Exclude<CommentRequest, { kind: "cover" } | { kind: "unmute" }>;

export function buildRequest(f: AskForm): AssetAsk {
  const reviewId = f.reviewId ? { reviewId: f.reviewId } : {};
  if (f.kind === "generate") return { kind: "generate", artifact: f.artifact, ...reviewId };
  if (f.kind === "variants") return { kind: "variants", count: clampCount(f.count), artifact: f.artifact, ...(f.basedOn ? { basedOn: f.basedOn } : {}), ...reviewId };
  if (f.from === "scratch") return { kind: "redo", artifact: f.artifact, from: "scratch", ...reviewId };
  if (!f.basedOn) throw new Error("there is no version to build on");
  return { kind: "redo", artifact: f.artifact, from: "version", basedOn: f.basedOn, ...reviewId };
}

/** What the request says in words (also the default text): "Generate cover 9:16 from the latest video (v03, not final)." */
export function describeRequest(r: AssetAsk, base: string): string {
  const art = r.artifact ? artifactName(r.artifact) : "the asset";
  const from = base ? ` from ${base}` : "";
  if (r.kind === "generate") return `Generate ${art}${from}.`;
  if (r.kind === "variants") return `${r.count} ${r.count === 1 ? "variant" : "variants"} of ${art}${r.basedOn ? ` based on ${r.basedOn}` : ""}${from}.`;
  if (r.from === "scratch") return `Redo ${art} from scratch${from}.`;
  return `Redo ${art} on top of ${r.basedOn}${from}.`;
}

/** The video the assets start from (decision 2): the final if there is one, else the latest version. The server freezes it. */
export function baseVideoLabel(video: Pick<PackageElement, "status" | "version" | "file"> | undefined): string {
  if (!video || !video.file) return "";
  if (video.status === "final") return "the final video";
  return video.version != null ? `the latest video (v${String(video.version).padStart(2, "0")}, not final)` : "the latest video (not final)";
}

/** The file of the base video, to hand to the agent as a ref. */
export const baseVideoFile = (video: Pick<PackageElement, "file"> | undefined): string | null => video?.file?.path ?? null;

/** A live notice (request-comment) is added only when the video review takes comments and an agent listens to it (BL-077). */
export function shouldNotify(review: { rid: string | null; state: ReviewState | null } | null | undefined, presence: Pick<ReviewPresence, "status"> | null): boolean {
  return !!review?.rid && review.state === "reviewing" && presence?.status === "listening";
}

export type AskState = "pending" | "picked" | "done" | "declined" | "invalid";
export const ASK_STATE_LABEL: Record<AskState, string> = { pending: "Pending", picked: "Picked up", done: "Done", declined: "Declined", invalid: "Unreadable status" };

/** Request files about this piece's artifact, newest first (as the server lists them), at most `max`. */
export function fileAsks(list: AgentRequestView[], piece: string, artifact: AskArtifact, max = 5): AgentRequestView[] {
  return list.filter((r) => r.asset && r.asset.artifact === artifact && r.pieces.includes(piece)).slice(0, max);
}

/** Short label of a request in the list (the web bundle cannot import core/export.ts: it pulls node modules). */
export function askLabel(r: CommentRequest): string {
  if (r.kind === "unmute") return unmuteText(r); // BL-163
  const art = r.artifact ? ` ${r.artifact}` : "";
  if (r.kind === "cover") return r.basedOn ? `cover${art} · use ${r.basedOn}` : `cover${art} · none`;
  if (r.kind === "variants") return `variants x${r.count}${art}${r.basedOn ? ` · on ${r.basedOn}` : ""}`;
  if (r.kind === "generate") return `generate${art}`;
  return `redo${art} ${r.from === "scratch" ? "from scratch" : `on top of ${r.basedOn ?? "?"}`}`;
}

/** BL-114: a request's title where it was made, in words ("Generate cover 9:16", "3 variants of thumb 16:9"). */
export function askTitle(r: CommentRequest | null | undefined): string {
  if (!r) return "Request";
  if (r.kind === "unmute") return unmuteText(r); // BL-163
  const art = r.artifact ? artifactName(r.artifact) : "the asset";
  if (r.kind === "generate") return `Generate ${art}`;
  if (r.kind === "variants") return `${r.count} ${r.count === 1 ? "variant" : "variants"} of ${art}${r.basedOn ? ` (on ${r.basedOn.match(/_([a-z])_v\d+$/)?.[1]?.toUpperCase() ?? r.basedOn})` : ""}`;
  if (r.kind === "redo") return `Redo ${art}${r.from === "scratch" ? " from scratch" : ""}`;
  return `Cover ${art}`;
}

/** BL-114: what the card lists: its request files, plus the ones just sent that the shared poll has not brought yet. */
export function withJustSent(files: AgentRequestView[], sent: AgentRequestView[], piece: string, artifact: AskArtifact, max = 5): AgentRequestView[] {
  const listed = fileAsks(files, piece, artifact, max);
  const ids = new Set(files.map((r) => r.id));
  const extra = sent.filter((r) => !ids.has(r.id) && r.asset?.artifact === artifact && r.pieces.includes(piece));
  return [...extra, ...listed].slice(0, max);
}
