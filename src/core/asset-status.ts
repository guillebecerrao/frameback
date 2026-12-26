/**
 * BL-136: where a piece's cover (or thumbnail) and post text stand, for the Review list. Pure: the server gathers the
 * facts (rounds, choices, comments, requests; `server/asset-status.ts`) and this file holds every rule.
 *
 * Two independent answers, never mixed:
 * - the DECISION: what the owner decided (`none`, `options`/`review` = not decided yet, `chosen`, `final`, `unknown`);
 * - the WORK on it: new delivery, waiting, working, declined… Any of them can come with any decision.
 *
 * `review.choice` lives in one round and is never copied to the next one (PROTOCOL §10.5), so the decision is the latest
 * one found in ANY round, the archived ones included.
 */
import { awaitsAnswer, awaitsVerification, hasNewMessage, isOnlyAnswered, isOpenComment } from "./review-tally.js";
import type { Comment, CommentRequest } from "./schema.js";

export const COVER_STATUS_ARTIFACTS = ["cover-9x16", "thumb-16x9", "cover-4x5"] as const;
export type StatusArtifact = (typeof COVER_STATUS_ARTIFACTS)[number] | "post";

/** `options`: covers to choose from; `review`: a text to approve; `unknown`: something could not be read. */
export type AssetDecision = "none" | "options" | "review" | "chosen" | "final" | "unknown";

export interface AssetStatus {
  artifact: StatusArtifact;
  decision: AssetDecision;
  /** the round and variant decided on; with no decision, the newest round (variant null) */
  version: number | null;
  variant: string | null;
  /** BL-139: another one was chosen after this one was approved: it stays the valid final until the new one is */
  final: { version: number | null; variant: string | null } | null;
  /** files (variants) in the newest round */
  options: number;
  /** why the decision is unknown */
  why: string | null;
  /** a round newer than the decision (or never opened by the owner). `seen`: opened, but still not decided */
  news: { version: number; count: number; seen: boolean } | null;
  /** asked and not taken by any agent. `change`: by a comment on the asset; else by a request */
  waiting: { since: string | null; change: boolean } | null;
  working: { change: boolean } | null;
  /** the agent said no; `file`: to a request (shown in the package), else to a comment (shown in its review) */
  declined: { note: string | null; file: boolean } | null;
  /** a request is done and brought no new round: its note is the answer */
  answered: { note: string | null } | null;
  /** a request whose state cannot be read */
  unreadable: boolean;
  toVerify: number;
  toAnswer: number;
  /** covers only: the decided cover against the one the current video carries. null = nothing to compare */
  inVideo: "carried" | "next" | "not-yet" | "without" | "unknown" | null;
  /** the image to show; `option`: nothing is decided, this is just one of the options */
  thumb: { file: string; mtimeMs: number; option: boolean } | null;
  /** the file whose review the state leads to; null = the piece's package in Publish */
  open: { file: string; rid: string | null } | null;
  /** things that wait on the owner (to see, to decide, to answer) */
  needs: number;
  /** BL-139: since when they wait (the oldest with a known time); null = nothing waits, or nobody knows since when */
  since: string | null;
}

export type AssetComment = Pick<Comment, "id" | "createdAt" | "human" | "agent" | "thread" | "carriedFrom" | "request" | "openedBy">;

export interface AssetRound {
  version: number;
  /** by variant; at least one */
  files: { file: string; stem: string; variant: string | null; mtimeMs: number }[];
  /** null: never opened for review; "unreadable": it has a review that cannot be read */
  review: { id: string; choice: { variant: string; at: string } | null; seenAt: string | null; comments: AssetComment[] } | null | "unreadable";
  rid: string | null;
}

export interface AssetRequest {
  created: string | null;
  state: "pending" | "picked" | "done" | "declined" | "invalid";
  note: string | null;
  /** when its state last changed */
  changedAt: string | null;
  asset: CommentRequest;
}

export interface AssetFacts {
  artifact: StatusArtifact;
  /** newest first */
  rounds: AssetRound[];
  /** `file` null: the manifest names a final that is not in the project; `stem`/`version` null: nobody knows where it came from */
  final: { stem: string | null; version: number | null; variant: string | null; at: string; file: string | null; mtimeMs: number } | null;
  /** this asset's requests; null = the requests folder cannot be read */
  requests: AssetRequest[] | null;
  /** the owner decided to keep what they had when this round was the newest */
  keptVersion: number | null;
  /** when the owner last saw the answers to this piece's requests (its package in Publish) */
  answersSeenAt: string | null;
  /** the piece's current video, when this artifact is its cover. `known`: what it carries could be read */
  video: { known: boolean; carries: string | null; wants: { basedOn: string | null } | null } | null;
}

const ms = (iso: string | null | undefined): number => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : -Infinity;
};
const arrival = (r: AssetRound): number => Math.max(...r.files.map((f) => f.mtimeMs));

interface Pick_ {
  kind: "chosen" | "final";
  at: number;
  version: number | null;
  variant: string | null;
  stem: string | null;
  /** null = the file is gone */
  file: { file: string; mtimeMs: number } | null;
  round: AssetRound | null;
}

/** The latest decision of the owner, or why it cannot be told. */
function decide(f: AssetFacts): { pick: Pick_ | null; why: string | null } {
  let pick: Pick_ | null = null;
  let blind: number | null = null;
  for (const r of f.rounds) {
    if (r.review === "unreadable") {
      blind = Math.max(blind ?? 0, r.version);
      continue;
    }
    const c = r.review?.choice;
    if (!c || (pick && pick.at >= ms(c.at))) continue;
    const file = r.files.find((x) => (x.variant ?? "a") === c.variant) ?? null;
    pick = { kind: "chosen", at: ms(c.at), version: r.version, variant: c.variant, stem: file?.stem ?? null, file, round: r };
  }
  const fin = f.final;
  // the latest decision wins; choosing again the very file that is final changes nothing
  if (fin && (!pick || ms(fin.at) >= pick.at || (fin.stem !== null && fin.stem === pick.stem))) {
    if (!fin.file) return { pick: null, why: "The final file is missing" };
    return { pick: { kind: "final", at: ms(fin.at), version: fin.version, variant: fin.variant, stem: fin.stem, file: { file: fin.file, mtimeMs: fin.mtimeMs }, round: f.rounds.find((r) => r.version === fin.version) ?? null }, why: null };
  }
  // a text has no choice to lose: an unreadable review hides nothing there
  if (f.artifact !== "post" && blind !== null && (!pick || blind > pick.version!)) return { pick: null, why: "A review cannot be read" };
  if (pick && !pick.file) return { pick: null, why: "The chosen file is missing" };
  return { pick, why: null };
}

/** The live comments that count now: the newest round's, and those written on an older one after the newest arrived. */
function liveComments(f: AssetFacts): AssetComment[] {
  const newest = f.rounds[0];
  if (!newest) return [];
  const carried = new Set(newest.review && newest.review !== "unreadable" ? newest.review.comments.filter((c) => c.carriedFrom).map((c) => `${c.carriedFrom!.review}/${c.carriedFrom!.id}`) : []);
  const out: AssetComment[] = [];
  for (const r of f.rounds) {
    if (!r.review || r.review === "unreadable") continue;
    const id = r.review.id;
    // "redo from the comments": the open request speaks for the comments it was made from
    const covered = Math.max(-Infinity, ...(f.requests ?? []).filter((q) => (q.state === "pending" || q.state === "picked") && q.asset.reviewId === id).map((q) => ms(q.created)));
    for (const c of r.review.comments) {
      if (c.human.status !== "open" && c.human.status !== "reopened") continue;
      if (c.request?.requestId) continue; // the notice of a request file: the file counts
      if (r !== newest && (ms(c.createdAt) <= arrival(newest) || carried.has(`${id}/${c.id}`))) continue;
      if (ms(c.createdAt) <= covered) continue;
      out.push(c);
    }
  }
  return out;
}

/** The agent acted and the human edited the comment afterwards: it is work again. */
const editedSince = (c: AssetComment) => c.agent.seenRevision != null && c.agent.seenRevision !== c.human.revision;

export function assetStatus(f: AssetFacts): AssetStatus {
  const newest = f.rounds[0] ?? null;
  const { pick, why } = decide(f);
  const decision: AssetDecision = why ? "unknown" : pick ? pick.kind : !newest ? "none" : f.artifact === "post" ? "review" : "options";

  // ---- a delivery to see or to decide on
  const seen = !!(newest?.review && newest.review !== "unreadable" && newest.review.seenAt);
  let news: AssetStatus["news"] = null;
  if (newest) {
    const entry = { version: newest.version, count: newest.files.length, seen };
    if (!pick) news = seen ? null : entry;
    else if (pick.version === null) news = !seen && arrival(newest) > pick.at ? entry : null; // a final copied by hand
    else if (newest.version > pick.version && f.keptVersion !== newest.version) news = entry;
  }

  // ---- work: the request files, then the comments (PROTOCOL §10.9: a comment that only announces a file never counts)
  let waiting = null as AssetStatus["waiting"];
  let working = null as AssetStatus["working"];
  let declined = null as AssetStatus["declined"];
  let answered: AssetStatus["answered"] = null;
  let unreadable = f.requests === null;
  let toVerify = 0;
  let toAnswer = 0;
  let since = Infinity;
  const owed = (at: number) => {
    if (Number.isFinite(at)) since = Math.min(since, at);
  };
  const wait = (since: string | null, change: boolean) => {
    waiting = { since: waiting && ms(waiting.since) <= ms(since) ? waiting.since : since, change: change || !!waiting?.change };
  };
  const requests = f.requests ?? [];
  for (const r of requests) {
    if (r.state === "pending") wait(r.created, !!r.asset.reviewId);
    else if (r.state === "picked") working = { change: !!r.asset.reviewId || !!working?.change };
    else if (r.state === "invalid") unreadable = true;
  }
  // the newest answer not seen yet, unless the owner asked again or a round arrived after it
  const answer = requests
    .filter((r) => (r.state === "done" || r.state === "declined") && ms(r.changedAt) > ms(f.answersSeenAt))
    .sort((a, b) => ms(b.changedAt) - ms(a.changedAt))[0];
  if (answer && !requests.some((r) => ms(r.created) > ms(answer.changedAt))) {
    const at = newest ? arrival(newest) : -Infinity;
    if (answer.state === "declined") declined = at > ms(answer.changedAt) ? null : { note: answer.note, file: true };
    else if (!news && at < ms(answer.created)) answered = { note: answer.note };
    if (declined || answered) owed(ms(answer.changedAt));
  }
  for (const c of liveComments(f)) {
    if (awaitsVerification(c)) {
      toVerify++;
      owed(arrival(newest!));
    } else if (awaitsAnswer(c)) {
      toAnswer++;
      owed(ms(c.thread[c.thread.length - 1]?.at));
    }
    else if (c.openedBy === "agent") {
      if (isOpenComment(c)) wait(c.thread[c.thread.length - 1]?.at ?? c.createdAt, true); // what the owner replied to a message of the agent
    }
    else if (c.agent.status === "pending" || editedSince(c) || hasNewMessage(c)) wait(c.createdAt, true);
    else if (c.agent.status === "declined") {
      if (c.thread[c.thread.length - 1]?.author !== "human") declined ??= { note: c.agent.reply?.trim() || null, file: false };
    } else if (c.agent.status !== "applied" && !isOnlyAnswered(c)) working = { change: true };
  }

  // ---- the decided cover against the one in the video
  let inVideo: AssetStatus["inVideo"] = null;
  if (pick?.stem && f.video) {
    const wants = f.video.wants;
    if (wants && wants.basedOn === null) inVideo = "without";
    else if (f.video.known && f.video.carries === pick.stem) inVideo = "carried";
    else if (wants?.basedOn === pick.stem) inVideo = "next";
    else inVideo = f.video.known ? "not-yet" : "unknown";
  }

  const option = newest?.files[0] ?? null;
  const thumb = f.artifact === "post" ? null : pick?.file ? { file: pick.file.file, mtimeMs: pick.file.mtimeMs, option: false } : option ? { file: option.file, mtimeMs: option.mtimeMs, option: true } : null;
  // an answer to a request is read in the package; a new round, in its own review; else the round decided on
  const target = declined?.file || answered ? null : news || !pick ? newest : pick.round ?? newest;

  // a text with a change on its way waits on the agent, not on the owner; covers still have to be chosen
  const undecided = decision === "options" || (decision === "review" && (!!news || (!waiting && !working)));
  if (newest && (undecided || news)) owed(arrival(newest));
  const needs = (undecided || news ? 1 : 0) + (declined ? 1 : 0) + (answered ? 1 : 0) + toVerify + toAnswer;
  return {
    artifact: f.artifact,
    decision,
    version: pick ? pick.version : newest?.version ?? null,
    variant: pick?.variant ?? null,
    final: pick?.kind === "chosen" && f.final?.file ? { version: f.final.version, variant: f.final.variant } : null,
    options: newest?.files.length ?? 0,
    why,
    news,
    waiting,
    working,
    declined,
    answered,
    unreadable,
    toVerify,
    toAnswer,
    inVideo,
    thumb,
    open: target ? { file: target.files[0].file, rid: target.rid } : null,
    needs,
    since: Number.isFinite(since) ? new Date(since).toISOString() : null,
  };
}
