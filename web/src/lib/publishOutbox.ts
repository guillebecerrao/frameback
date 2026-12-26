/**
 * What was confirmed in "Publish to…" and has no answer yet (BL-134). It may have arrived, so until that is known it is the only
 * thing that can be sent for the piece, always with the same `requestId`. It lives in the page and not in the dialog: closing
 * and opening it again changes nothing. What settles it is the server, asked for that `requestId`. No DOM (publishOutbox.test.ts).
 */
import type { ProjectPublishResponse, PublicationView, PublishRequest } from "@core/publish";
import { ApiError } from "../api/client";
import { newRequestId, sentence, type Attempt } from "./publishTo";

/** With the connection cut, the request may still be reaching the server: before this, not finding it proves nothing. */
const ARRIVAL_MS = 10_000;

export interface Outgoing<X> {
  requestId: string;
  /** `doubt`: it was sent and nothing says whether it arrived */
  phase: "sending" | "doubt";
  /** what the server answered the last time, if it did */
  reason: string | null;
  /** what the dialog needs to go on when it opens again */
  extra: X;
}

export type Settled = { is: "arrived"; publication: PublicationView } | { is: "lost"; reason: string | null } | { is: "waiting" | "preparing" | "unreadable" };

/** An answer of Frameback itself; not of something in between, nor half of one. */
const answered = (e: unknown): e is ApiError => e instanceof ApiError && e.status > 0 && !!e.code;

export function createOutbox<T, X>(post: (req: PublishRequest) => Promise<T>, now: () => number = Date.now, id: () => string = newRequestId) {
  /** the last one that did not arrive: if it shows up late, sending the same again must not make two */
  let lost: { content: string; requestId: string } | null = null;
  let open: (Outgoing<X> & { attempt: Attempt; content: string; sureFrom: number }) | null = null;
  let flight: Promise<T> | null = null;

  const go = (first: boolean): Promise<T> => {
    const mine = open!;
    mine.phase = "sending";
    flight = post({ ...mine.attempt, requestId: mine.requestId, confirm: true }).then((v) => {
      if (open === mine) open = lost = null;
      return v;
    }, (e: unknown) => {
      // refusing the first try says that it was not taken; refusing a later one says nothing about the one before
      if (first && answered(e) && e.status < 500) { if (open === mine) open = lost = null; }
      else {
        mine.phase = "doubt";
        mine.reason = answered(e) ? sentence(e.message) : null;
        mine.sureFrom = answered(e) ? mine.sureFrom : now() + ARRIVAL_MS;
      }
      throw e;
    }).finally(() => { flight = null; });
    return flight;
  };

  return {
    open: (): Outgoing<X> | null => open,
    /** A second press joins the first. Each confirmation has its own `requestId`, also with the same content; only one whose fate is not known, or that was lost, keeps it. */
    send(attempt: Attempt, extra: X): Promise<T> {
      const content = JSON.stringify(attempt);
      if (open && content !== open.content) return Promise.reject(new Error("It is not known yet whether the previous one arrived."));
      if (flight) return flight;
      if (open) return go(false);
      open = { attempt, content, requestId: lost?.content === content ? lost.requestId : id(), phase: "sending", reason: null, extra, sureFrom: 0 };
      return go(true);
    },
    /** The very same confirmation, once more. */
    again: (): Promise<T> => flight ?? (open ? go(false) : Promise.reject(new Error("There is nothing to send again."))),
    /** What an answer of the server, asked at `askedAt`, says about `requestId`. */
    settle(requestId: string, data: ProjectPublishResponse, askedAt: number): Settled {
      const mine = open?.requestId === requestId ? open : null;
      const publication = data.publications.find((p) => p.requestId === requestId);
      if (publication) { if (mine) open = lost = null; return { is: "arrived", publication }; }
      if (data.preparing?.includes(requestId)) return { is: "preparing" };
      if (mine && (mine.phase === "sending" || askedAt < mine.sureFrom)) return { is: "waiting" };
      if (data.unreadable.length) return { is: "unreadable" }; // it could be that one
      if (mine) { lost = { content: mine.content, requestId }; open = null; }
      return { is: "lost", reason: mine?.reason ?? null };
    },
  };
}

const boxes = new Map<string, unknown>();
/** The one of a piece, the same for as long as the page is loaded. */
export function outboxOf<T, X>(project: string, piece: string, post: (req: PublishRequest) => Promise<T>): ReturnType<typeof createOutbox<T, X>> {
  const key = `${project}|${piece}`;
  if (!boxes.has(key)) boxes.set(key, createOutbox<T, X>(post));
  return boxes.get(key) as ReturnType<typeof createOutbox<T, X>>;
}
/** Something of this piece waits to be known. */
export const inDoubt = (project: string, piece: string): boolean => !!(boxes.get(`${project}|${piece}`) as ReturnType<typeof createOutbox> | undefined)?.open();
