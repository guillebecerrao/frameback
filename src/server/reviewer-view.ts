/**
 * What a `--share` reviewer may see of a review and its events. Live versions are the owner's, so a reviewer
 * does not learn that one exists: the agent stores the folder of the next one (`…_vNN.round`) in `review.nextVideo`,
 * which is also told in `review.state` events and in every answer that returns the review.
 */
import type { Response } from "express";
import type { Event } from "../core/schema.js";

const LIVE_FOLDER = /\.round\/*$/i;
const isLive = (v: unknown): boolean => typeof v === "string" && LIVE_FOLDER.test(v);

export const isReviewer = (res: Response): boolean => res.locals.principal === "reviewer";

/** A review (or anything that is not one, returned as is) as the reviewer may see it. */
export function reviewForReviewer<T>(review: T): T {
  if (!review || typeof review !== "object" || !("nextVideo" in review) || !isLive(review.nextVideo)) return review;
  return { ...review, nextVideo: null };
}

/** Keys of an event's data that hold a file the producer named (never text a person wrote). */
const PATH_KEYS = ["nextVideo", "from", "to", "file"];

export function eventForReviewer(ev: Event): Event {
  if (!ev.data) return ev;
  // asking for a full-quality render is the owner's, with the options and volumes of a live version
  if (/^review\.final_(requested|delivered|request_cancelled)$/.test(ev.type)) return { ...ev, data: {} };
  const data = { ...ev.data };
  for (const k of PATH_KEYS) if (isLive(data[k])) data[k] = null;
  return { ...ev, data };
}
