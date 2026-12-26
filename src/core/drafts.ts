/**
 * BL-164 (PROTOCOL §9.9.2): a draft is reviewed in low resolution; approving it asks for the full-quality render of the
 * same montage. The montage is what the timeline says is cut, kept and muted, never how it is shown.
 */
import { createHash } from "node:crypto";
import type { Timeline } from "./schema.js";

/** A key order that does not depend on how the producer wrote the file. */
function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])]));
  return v;
}

/** SHA-256 of duration, cover, coverFrames, tracks and muted: the same in a draft and in its full-quality render. */
export function montageOf(t: Timeline): string {
  const m = { duration: t.duration ?? null, cover: t.cover ?? null, coverFrames: t.coverFrames ?? 0, tracks: t.tracks, muted: t.muted ?? [] };
  return createHash("sha256").update(JSON.stringify(stable(m))).digest("hex");
}

/** `quality` as compared: invisible characters out, spaces collapsed, lower case; null when it is not a string. */
export function normalQuality(q: unknown): string | null {
  if (typeof q !== "string") return null;
  return q.normalize("NFKC").replace(/[\u00ad\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

export const isDraftTimeline = (t: { quality?: unknown } | null | undefined): boolean => normalQuality(t?.quality) === "draft";

/** A warning (never a refusal) for a `quality` that is neither `draft` nor `full`; null when absent or known. */
export function qualityWarning(q: unknown): string | null {
  if (q === undefined || q === null) return null;
  const n = normalQuality(q);
  if (n === "draft" || n === "full") return null;
  return `quality ${JSON.stringify(q).slice(0, 60)} is not "draft" or "full": Frameback treats this version as full quality`;
}
