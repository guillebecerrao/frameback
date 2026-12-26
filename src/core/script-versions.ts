/**
 * Script versions of a review (BL-042, PROTOCOL §8.5): the script frozen for each review along the `review.previous`
 * chain (read-only), plus the producer's `original` (pre-recording) script when the current sidecar carries it.
 * Everything is derived from the current review: a caller can never name a path, only an id of its own chain.
 */
import type { Script, ScriptStatus, Timeline } from "./schema.js";
import type { ScriptVersionDoc, ScriptVersionInfo, ScriptVersionList } from "./api.js";
import { resolvePreviousReviewDir } from "./chain.js";
import { readReview, readScript, readTimeline, reviewExists } from "./store.js";

/** More than this many versions is a broken (or hostile) chain; the walk stops. */
const MAX_CHAIN = 200;
const SAFE_ID = /^[^/\\\0]{1,200}$/;

interface ChainItem { reviewId: string; dir: string; isCurrent: boolean }

/**
 * The review itself, then its `previous` reviews, newest first. The previous review is the sibling folder, or (BL-075)
 * the same review archived in `entregas/<piece>/anteriores/review/` (or the flat `entregas/anteriores/review/`), resolved by name inside the project (see chain.ts).
 * Cycles, missing and ambiguous reviews end it.
 */
async function chainOf(reviewDir: string): Promise<ChainItem[]> {
  const out: ChainItem[] = [];
  const seen = new Set<string>();
  let dir = reviewDir;
  let isCurrent = true;
  for (let i = 0; i < MAX_CHAIN; i++) {
    if (!(await reviewExists(dir))) break;
    const review = await readReview(dir);
    if (seen.has(review.id)) break;
    seen.add(review.id);
    out.push({ reviewId: review.id, dir, isCurrent });
    const prev = review.previous;
    if (!prev || prev === "." || prev === ".." || !SAFE_ID.test(prev)) break;
    const found = await resolvePreviousReviewDir(dir).catch(() => null);
    if (!found) break;
    dir = found;
    isCurrent = false;
  }
  return out;
}

async function infoOf(item: ChainItem, position: number): Promise<ScriptVersionInfo | null> {
  const review = await readReview(item.dir);
  const script = await readScript(item.dir);
  if (!script) return null;
  return {
    id: item.reviewId,
    kind: "version",
    label: `v${script.version ?? position}`,
    reviewId: item.reviewId,
    createdAt: script.createdAt ?? review.script?.sourceMtime ?? review.createdAt,
    scriptId: script.scriptId,
    version: script.version,
    isCurrent: item.isCurrent,
  };
}

/** Oldest first, the current version last, then "original" when the current script carries one. */
export async function listScriptVersions(reviewDir: string): Promise<ScriptVersionList> {
  const chain = await chainOf(reviewDir);
  const versions: ScriptVersionInfo[] = [];
  for (const item of [...chain].reverse()) {
    const info = await infoOf(item, versions.length + 1);
    if (info) versions.push(info);
  }
  const current = await readScript(reviewDir);
  if (current?.original) {
    versions.push({
      id: "original", kind: "original", label: "Original", reviewId: null,
      createdAt: current.original.createdAt ?? null, scriptId: current.scriptId, version: null, isCurrent: false,
    });
  }
  // a lone current version (or only an unreadable chain) is not a choice
  return { versions: versions.length > 1 ? versions : [] };
}

/** One of the listed versions as a document the script pane can show. Null when `id` is not in this review's chain. */
export async function readScriptVersion(reviewDir: string, id: string): Promise<ScriptVersionDoc | null> {
  const list = (await listScriptVersions(reviewDir)).versions;
  const info = list.find((v) => v.id === id);
  if (!info) return null;
  if (info.kind === "original") {
    const cur = await readScript(reviewDir);
    if (!cur?.original) return null;
    const { createdAt: _c, ...content } = cur.original;
    // the original has no timing: drop any placement so nothing pretends to be in the video
    const sections = content.sections.map((s) => ({ ...s, ranges: [], beats: null }));
    const script: Script = { ...cur, ...content, sections, original: null, createdAt: cur.original.createdAt ?? null };
    return { info, script, timeline: null, status: null, warnings: [] };
  }
  const chain = await chainOf(reviewDir);
  const item = chain.find((c) => c.reviewId === id);
  if (!item) return null;
  const [script, timeline, review] = await Promise.all([readScript(item.dir), readTimeline(item.dir), readReview(item.dir)]);
  if (!script) return null;
  const status: ScriptStatus | null = review.script?.status ?? null;
  return { info, script, timeline: timeline as Timeline | null, status, warnings: review.script?.warnings ?? [] };
}
