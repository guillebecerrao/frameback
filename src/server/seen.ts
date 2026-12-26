/**
 * BL-123: the owner's first open of a review, kept next to the review as Frameback-owned state:
 * `<reviewDir>/.owner.json` = `{ "seenAt": "<ISO>" }`. It moves with the review dir when a producer archives the version
 * (`anteriores/`), never touches `events.ndjson` (no event, so agents are not woken) nor `final/`. Only the owner and the
 * local client write it (`POST /api/reviews/:rid/seen`, capability `review.open`); a reviewer link never does.
 */
import { promises as fsp } from "node:fs";
import path from "node:path";

export const OWNER_STATE_FILE = ".owner.json";
const MAX_BYTES = 4096;

const fileOf = (reviewDir: string) => path.join(reviewDir, OWNER_STATE_FILE);

/** The recorded first open, or null (missing, not a regular file, too big, invalid). Never follows a symlink. */
export async function readSeenAt(reviewDir: string): Promise<string | null> {
  try {
    const st = await fsp.lstat(fileOf(reviewDir));
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    const data = JSON.parse(await fsp.readFile(fileOf(reviewDir), "utf8")) as { seenAt?: unknown };
    return typeof data?.seenAt === "string" && !Number.isNaN(Date.parse(data.seenAt)) ? data.seenAt : null;
  } catch {
    return null;
  }
}

/** Signature of the owner file (mtime + size), for caches; "none" when it is missing. */
export async function seenSig(reviewDir: string): Promise<string> {
  const st = await fsp.lstat(fileOf(reviewDir)).catch(() => null);
  return st ? `${st.mtimeMs}:${st.size}` : "none";
}

let tmpCounter = 0;
/** Records the first open (idempotent: a later open keeps the first time). Atomic: temp file + rename. */
export async function markSeen(reviewDir: string, now: Date = new Date()): Promise<{ seenAt: string; first: boolean }> {
  const known = await readSeenAt(reviewDir);
  if (known) return { seenAt: known, first: false };
  const st = await fsp.lstat(reviewDir);
  if (!st.isDirectory()) throw new Error("not a review directory");
  const seenAt = now.toISOString();
  const tmp = `${fileOf(reviewDir)}.${process.pid}.${++tmpCounter}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify({ seenAt }) + "\n", { flag: "wx" });
  await fsp.rename(tmp, fileOf(reviewDir));
  return { seenAt, first: true };
}
