/**
 * BL-136: what the owner has seen or settled in a project, the same on every device (before, "seen" requests lived in
 * each browser). `.frameback/owner-seen.json`, written only by Frameback:
 *
 *   { "requests": "<ISO>",                       the project's requests finished up to then were seen
 *     "answers": { "<piece>": "<ISO>" },         the piece's package (where those answers are shown) was opened
 *     "kept": { "<piece>/<artifact>": <NN> } }   the owner kept the cover / text they had when round NN arrived
 *
 *   POST /api/project/seen {path, requests? | piece? | keep?: {piece, artifact, version}} -> 200 {requestsSeenAt}
 *
 * Capability `review.open`: the owner and the local client; a reviewer link gets 403 and never marks anything. Opening a
 * delivery is not here: that is the review's own `.owner.json` (seen.ts).
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import express, { type Express } from "express";
import { z } from "zod";
import { COVER_STATUS_ARTIFACTS, FRAMEBACK_DIR, PIECE_RE } from "../core/index.js";
import { can } from "./capabilities.js";
import { framebackDirIsPlain, writeFramebackJson } from "./frameback-dir.js";
import { principalOf, resolveProject, sendError, type ProjectIndex } from "./projects.js";

export const OWNER_SEEN_FILE = "owner-seen.json";
const MAX_BYTES = 256 * 1024;

export interface OwnerSeen {
  requests: string | null;
  answers: Record<string, string>;
  kept: Record<string, number>;
}

const isIso = (v: unknown): v is string => typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v));
const entries = (v: unknown): [string, unknown][] => (v && typeof v === "object" && !Array.isArray(v) ? Object.entries(v) : []);

/** Missing or unreadable reads as "nothing seen": things show again, they are never hidden by mistake. No symlinks. */
export async function readOwnerSeen(projectReal: string): Promise<OwnerSeen> {
  const none: OwnerSeen = { requests: null, answers: {}, kept: {} };
  try {
    if (!(await framebackDirIsPlain(projectReal))) return none;
    const file = path.join(projectReal, FRAMEBACK_DIR, OWNER_SEEN_FILE);
    const st = await fsp.lstat(file);
    if (!st.isFile() || st.size > MAX_BYTES) return none;
    const raw = JSON.parse(await fsp.readFile(file, "utf8")) as Record<string, unknown> | null;
    return {
      requests: isIso(raw?.requests) ? raw.requests : null,
      answers: Object.fromEntries(entries(raw?.answers).filter((e): e is [string, string] => PIECE_RE.test(e[0]) && isIso(e[1]))),
      kept: Object.fromEntries(entries(raw?.kept).filter((e): e is [string, number] => Number.isInteger(e[1]))),
    };
  } catch {
    return none;
  }
}

const queue = new Map<string, Promise<unknown>>();
/** Applies `change` to the stored state (one write at a time per project). False: `.frameback` is not a plain folder. */
async function updateOwnerSeen(projectReal: string, change: (s: OwnerSeen) => boolean): Promise<OwnerSeen | null> {
  const run = (queue.get(projectReal) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    if (!(await framebackDirIsPlain(projectReal))) return null;
    const s = await readOwnerSeen(projectReal);
    if (change(s)) await writeFramebackJson(projectReal, OWNER_SEEN_FILE, s);
    return s;
  });
  queue.set(projectReal, run);
  return run;
}

const Piece = z.string().max(80).regex(PIECE_RE);
const Body = z
  .object({
    path: z.string().min(1).max(4096),
    /** the newest finished request on screen (a server time) */
    requests: z.string().refine(isIso).optional(),
    piece: Piece.optional(),
    keep: z.object({ piece: Piece, artifact: z.enum([...COVER_STATUS_ARTIFACTS, "post"]), version: z.number().int().min(1).max(99999) }).strict().optional(),
  })
  .strict()
  .refine((b) => [b.requests, b.piece, b.keep].filter((x) => x !== undefined).length === 1, "exactly one of requests, piece, keep");

export function mountOwnerSeenRoute(app: Express, { index }: { index: ProjectIndex | null }): void {
  app.post("/api/project/seen", express.json({ limit: "16kb" }), (req, res, next) => {
    void (async () => {
      res.setHeader("Cache-Control", "no-store");
      if (!can(principalOf(req, res), "review.open")) return sendError(res, 403, "forbidden", "not available for this access");
      const b = Body.safeParse(req.body);
      if (!b.success) return sendError(res, 400, "invalid_request", `${b.error.issues[0]?.path.join(".") || "body"}: ${b.error.issues[0]?.message ?? "invalid"}`);
      const found = await resolveProject(index, res, b.data.path);
      if (!found) return;
      const now = new Date().toISOString();
      const { requests, piece, keep } = b.data;
      const s = await updateOwnerSeen(await fsp.realpath(found.abs), (seen) => {
        if (requests !== undefined) {
          // never back, never into the future
          const at = Date.parse(requests) > Date.parse(now) ? now : new Date(requests).toISOString();
          if (seen.requests && Date.parse(seen.requests) >= Date.parse(at)) return false;
          seen.requests = at;
        }
        if (piece) seen.answers[piece] = now;
        if (keep) seen.kept[`${keep.piece}/${keep.artifact}`] = keep.version;
        return true;
      });
      if (!s) return sendError(res, 403, "frameback_dir_unsafe", "the project's .frameback is not a plain folder: nothing was written");
      res.json({ requestsSeenAt: s.requests });
    })().catch(next);
  });
}
