/** Read the script frozen for a review (PROTOCOL §8.1): `review.script.file`, by default `script.json`. */
import { promises as fs } from "node:fs";
import { parseScript } from "./script.js";
import { insideReview, readReview } from "./store.js";
import type { Review, Script } from "./schema.js";

export interface ReadFrozenScript {
  script: Script;
  /** `review.script` (status, warnings, source) when the review records it; null when only the file exists */
  info: Review["script"] | null;
  /** problems found while re-parsing the frozen copy (never fatal) */
  warnings: string[];
}

/** Returns null when the review has no frozen script. Throws when the frozen file exists but is unusable. */
export async function readFrozenScript(reviewDir: string): Promise<ReadFrozenScript | null> {
  const review = await readReview(reviewDir);
  const rel = review.script?.file ?? "script.json";
  const file = insideReview(reviewDir, rel);
  if (!file) throw new Error(`the frozen script path '${rel}' escapes the review folder`);
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  const parsed = parseScript(raw, { videoDuration: review.video?.duration ?? null });
  if (!parsed.ok) throw new Error(`the frozen script ${rel} is not valid: ${parsed.errors.join("; ")}`);
  return { script: parsed.script, info: review.script ?? null, warnings: parsed.warnings };
}
