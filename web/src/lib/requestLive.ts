/**
 * BL-114: the state of a request shown where it was made (Publish's "Ask the agent", the covers review's "Ask for
 * variants", the project's request sheet), and no duplicate of an open one. Pure helpers, no React.
 *
 * Steps: Sent (pending) → Received (picked: the session took it) → Done (note + delivery) or Declined (note). The request
 * file's sidecar is the source of truth (PROTOCOL §11.2); a request-comment in a covers review reads its agent status.
 */
import type { AgentRequestKind, AgentRequestState, AgentRequestView } from "@core/api";
import type { AgentStatus, Comment, HumanStatus } from "@core/schema";

export type LiveStep = "sent" | "received" | "done" | "declined" | "unknown";

export const LIVE_LABEL: Record<LiveStep, string> = { sent: "Sent", received: "Received", done: "Done", declined: "Declined", unknown: "Unreadable status" };

/** The step of a request file's state. */
export function stepOf(state: AgentRequestState): LiveStep {
  if (state === "pending") return "sent";
  if (state === "picked") return "received";
  if (state === "done" || state === "declined") return state;
  return "unknown";
}

/** Pending or taken: a request somebody still has to finish. */
export const isOpenState = (s: AgentRequestState): boolean => s === "pending" || s === "picked";

/**
 * The line under a request's state. `listening`: an agent session listens now (true), nobody does (false), unknown
 * (null: an older server, or not read yet). Done / Declined carry the agent's note when it left one.
 */
export function liveLine(step: LiveStep, listening: boolean | null, note: string | null): string {
  if (step === "sent") {
    if (listening === true) return "An agent session is listening: it will take it now.";
    if (listening === false) return "No agent session is listening now; the next session will take it.";
    return "Saved as a request: the next agent session takes it.";
  }
  if (step === "received") return "The Mac session took it and is working on it.";
  if (step === "done") return note?.trim() || "Done. The agent left no note.";
  if (step === "declined") return note?.trim() || "Declined. The agent left no note.";
  return "The agent's status file cannot be read.";
}

/** What is about to be asked, to compare with what is open. */
export interface AskCandidate {
  kind: AgentRequestKind;
  pieces: string[];
  /** the asset it is about (an asset request); absent = a project request */
  artifact?: string | null;
  /** the user's text: only compared for `other`, which says nothing by its kind */
  text?: string;
}

const norm = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const samePieces = (a: string[], b: string[]) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

/**
 * BL-114 duplicate match: the same kind, for the same piece(s) and, for an asset request, the same artifact. A project
 * request of kind `other` is the same only with the same text (its kind alone says nothing). Any count, base or details:
 * "variants of cover 9:16 for the reel" is the same ask whether it is 3 or 4 of them.
 */
export function sameAsk(r: Pick<AgentRequestView, "kind" | "pieces" | "asset" | "text">, c: AskCandidate): boolean {
  if (r.kind !== c.kind || !samePieces(r.pieces, c.pieces)) return false;
  const artifact = c.artifact ?? null;
  if ((r.asset?.artifact ?? null) !== artifact) return false;
  if (!artifact && c.kind === "other") return norm(r.text) === norm(c.text);
  return true;
}

/** The newest open request (pending or taken) that is the same ask as `c`, or null. The list is newest first. */
export function openDuplicate(list: AgentRequestView[], c: AskCandidate): AgentRequestView | null {
  return list.find((r) => isOpenState(r.state) && sameAsk(r, c)) ?? null;
}

// ---------------------------------------------------------------- polling ----

export const POLL_SLOW_MS = 20_000;
export const POLL_FAST_MS = 5_000;

/** A pending request nobody listens to is polled fast only this long after it was made (then the next session takes it). */
export const FAST_PENDING_MS = 15 * 60_000;

/**
 * 5 s while a request shown where it was made is still open, else the shared 20 s. A taken one is always "about to
 * change"; a pending one only while a session listens (or we cannot tell) or while it is fresh: a request left for the
 * next session does not keep a phone polling fast for hours.
 */
export function pollMs(list: AgentRequestView[] | null | undefined, watched: Iterable<string>, o: { listening?: boolean | null; now?: number } = {}): number {
  const ids = new Set(watched);
  if (!ids.size || !list) return POLL_SLOW_MS;
  const now = o.now ?? Date.now();
  const hot = (r: AgentRequestView) => {
    if (!ids.has(r.id) || !isOpenState(r.state)) return false;
    if (r.state === "picked" || o.listening !== false) return true;
    const t = r.created ? Date.parse(r.created) : NaN;
    return Number.isFinite(t) && now - t < FAST_PENDING_MS;
  };
  return list.some(hot) ? POLL_FAST_MS : POLL_SLOW_MS;
}

// ------------------------------------------------------------ sending ----

/** A fresh idempotency key per send (the server answers a replay of it with the same request). */
export function newIdempotencyKey(rand: () => number = Math.random): string {
  const c = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : null;
  if (c) return c.replace(/-/g, "");
  return Array.from({ length: 24 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(rand() * 36)]).join("");
}

/**
 * A guard for one send at a time: `run` returns null (and does nothing) while a send is in flight, so a double tap that
 * slips past the disabled button still makes one request. The key stays the same until a send succeeds or `reset`.
 */
export function sendGuard() {
  let busy = false;
  let key: string | null = null;
  return {
    get busy() { return busy; },
    key(): string { return (key ??= newIdempotencyKey()); },
    reset() { key = null; },
    async run<T>(fn: (key: string) => Promise<T>): Promise<T | null> {
      if (busy) return null;
      busy = true;
      try {
        const out = await fn(this.key());
        key = null; // made: the next send is a new request
        return out;
      } finally {
        busy = false;
      }
    },
  };
}

// --------------------------------------------- covers review (request-comments) ----

/** The step of a request-comment in a covers review, from the agent's status of the comment. */
export function commentStep(agent: AgentStatus | null | undefined, human: HumanStatus): LiveStep {
  if (human === "resolved_by_human" || human === "verified") return "done";
  if (!agent || agent === "pending") return "sent";
  if (agent === "applied") return "done";
  if (agent === "declined") return "declined";
  return "received"; // acknowledged, in_progress, prepared, needs_info
}

/** The variants asks of a review (request-comments), newest first; deleted ones left out. */
export function reviewAsks(comments: Comment[]): Comment[] {
  return comments
    .filter((c) => c.request?.kind === "variants" && c.human.status !== "deleted")
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/** The newest still-open variants ask of a review (sent or received), or null. */
export function openReviewAsk(comments: Comment[]): Comment | null {
  return reviewAsks(comments).find((c) => { const s = commentStep(c.agent?.status, c.human.status); return s === "sent" || s === "received"; }) ?? null;
}

/** The agent's last word on a request-comment (its reply, else its last thread message). */
export function commentNote(c: Comment): string | null {
  const last = [...c.thread].reverse().find((m) => m.author === "agent");
  return c.agent?.reply?.trim() || last?.text?.trim() || null;
}

/**
 * BL-114: a request seen open in the previous poll is finished (done / declined) now. Only that transition is true: a
 * first read (`prev` null) or a list that did not change says false, so the frame re-reads the project once per finish
 * (the delivery link needs the new files), never on every poll.
 */
export function finishedSince(prev: AgentRequestView[] | null | undefined, next: AgentRequestView[] | null | undefined): boolean {
  if (!prev || !next) return false;
  const was = new Map(prev.map((r) => [r.id, r.state]));
  return next.some((r) => (r.state === "done" || r.state === "declined") && isOpenState(was.get(r.id) ?? "done"));
}
