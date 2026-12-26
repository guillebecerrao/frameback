/**
 * Orders the answers that write the review on screen (BL-127). Several requests can be in flight at once and land in any
 * order, so each one carries the event `seq` of its data (`lastSeq` of the bundle, `X-Frameback-Seq` elsewhere):
 * - a GET reads the seq BEFORE its data: the data holds at least every change up to it;
 * - a mutation reads it AFTER writing: a GET with that seq or a later one holds the mutation.
 * One `SeqGate` per thing on screen (the comments, the bundle); both endpoints feed the gate of the comments.
 */
import type { Comment } from "@core/schema";
import { isAlive, upsertComment } from "./comments";

export type Verdict =
  /** put it on screen */
  | "take"
  /** something newer is on screen already: drop it */
  | "old"
  /** it misses a local change: drop it and make sure a fresh one is asked for */
  | "behind";

/** After this many answers in a row below what we expect, the server's log went back (recreated review): trust the next. */
const MAX_LOW = 3;

/** Waits before asking again while behind: three quick ones, then slow ones for as long as it takes (the last repeats). */
const RETRY_MS = [160, 320, 640, 5_000, 10_000, 20_000, 30_000];

export class SeqGate {
  /** seq of the fetched data on screen, and which request brought it */
  have = 0;
  private from = 0;
  /** seq of the last local change applied on top: older answers may miss it */
  private floor = 0;
  /** seq of the last event that changes this data */
  private want = 0;
  private dropped = false;
  private tries = 0;
  private low = 0;
  private trustFrom = Infinity;

  /** An event changed this data. */
  expect(seq: number): void {
    if (seq > this.want) { this.want = seq; this.allowRetries(); }
  }

  /** A local change is on screen. */
  applied(seq: number): void {
    if (seq > this.floor) { this.floor = seq; this.allowRetries(); }
  }

  /** The screen lacks an event, or an answer was dropped and nothing newer came: a fresh one is due. */
  get behind(): boolean {
    return this.dropped || this.have < this.want;
  }

  /** The newest seq on screen, fetched or local. */
  get newest(): number {
    return Math.max(this.have, this.floor);
  }

  /** Start again with the quick retries. */
  allowRetries(): void {
    this.tries = 0;
    this.low = 0;
    this.trustFrom = Infinity;
  }

  /** The wait before the next retry. `failed`: no answer came (it says nothing about the log). `nextRequest`: the counter that retry will get, or less. */
  nextRetry(nextRequest: number, failed: boolean): number {
    if (!failed && ++this.low === MAX_LOW) this.trustFrom = nextRequest;
    return RETRY_MS[Math.min(this.tries++, RETRY_MS.length - 1)];
  }

  /** `request`: a counter taken when the request started; it breaks the tie between two answers with the same seq. */
  judge(seq: number, request: number): Verdict {
    if (request >= this.trustFrom && seq < Math.max(this.want, this.floor)) {
      this.want = this.floor = seq;
    } else if (seq < this.floor) {
      this.dropped = true;
      return "behind";
    } else if (seq < this.have || (seq === this.have && request < this.from)) return "old";
    this.have = seq;
    this.from = request;
    this.dropped = false;
    if (!this.behind) this.allowRetries();
    return "take";
  }
}

/**
 * A comment returned by a mutation, over the list on screen. Returns the same list when the answer arrives late: the
 * list already holds a newer write of that comment, or already lost it (`removedAt`: comments deleted here, by id).
 */
export function applyLocalComment(list: Comment[], c: Comment, seq: number | undefined, have: number, removedAt: Map<string, string>): Comment[] {
  const current = list.find((x) => x.id === c.id);
  if (current && c.updatedAt < current.updatedAt) return list;
  if (!isAlive(c)) removedAt.set(c.id, c.updatedAt);
  else if (!current && ((seq !== undefined && seq <= have) || (removedAt.get(c.id) ?? "") > c.updatedAt)) return list;
  return upsertComment(list, c);
}
