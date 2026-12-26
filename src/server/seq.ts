/**
 * The event `seq` an answer about a review belongs to, so the web can order answers that arrive late (BL-127). GETs read
 * it before their data (the data holds at least every change up to it); mutations after writing (a GET with that seq or
 * a later one holds the mutation). The bundle carries it as `lastSeq`.
 */
import type { Response } from "express";
import { lastSeq } from "../core/store.js";
import { isReviewer, reviewForReviewer } from "./reviewer-view.js";

export const SEQ_HEADER = "X-Frameback-Seq";

/** Answers a mutation of a review with what it wrote and the seq that covers it. */
export async function sendWritten(res: Response, reviewDir: string, body: unknown): Promise<void> {
  res.setHeader(SEQ_HEADER, await lastSeq(reviewDir));
  res.json(isReviewer(res) ? reviewForReviewer(body) : body);
}
