/**
 * BL-118 — the optional `multicam` field of the timeline sidecar (docs/PROTOCOL.md §6.1). Zod only, so `schema.ts` can
 * import it without a cycle. The mapping and the waveform live in `multicam.ts`.
 */
import { z } from "zod";

export const MULTICAM_LIMITS = {
  speakers: 8,
  videoRefs: 32,
  segments: 5000,
  peaks: 600_000,
  /** an external peaks file (`peaks.file`) is read only up to this size */
  peaksFileBytes: 16 * 1024 * 1024,
} as const;

/** Colour keys a producer may use; any other slug gets a stable colour from the speaker id. */
export const MULTICAM_COLORS = ["blue", "orange", "green", "purple", "pink", "teal", "yellow", "red"] as const;

const Time = z.number().finite();
const NonNeg = z.number().finite().nonnegative();
const RelFile = z.string().min(1).max(1024);
const Slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, "a slug: lowercase letters, digits, '-' or '_' (max 40)");

export const MulticamSegment = z
  .object({ outStart: NonNeg, outEnd: NonNeg, srcStart: NonNeg })
  .refine((s) => s.outEnd > s.outStart, { message: "outEnd must be greater than outStart" });

/** Precomputed peaks of a file: `rate` per second of FILE time, inline (`data`) or in a JSON file next to it (`file`). */
export const MulticamPeaks = z
  .object({
    rate: z.number().finite().min(1).max(100),
    data: z.array(NonNeg).max(MULTICAM_LIMITS.peaks).optional(),
    file: RelFile.optional(),
  })
  .refine((p) => (p.data != null) !== (p.file != null), { message: "peaks needs exactly one of data or file" });

const RefFields = {
  file: RelFile.optional(),
  /** the file's time 0 sits at `at` on the recording clock (the cuts' source clock) */
  at: Time.optional(),
  /** explicit deliverable → file mapping */
  segments: z.array(MulticamSegment).max(MULTICAM_LIMITS.segments).optional(),
  /** the clock `at` refers to, when not the multicam default */
  clock: z.string().min(1).max(120).optional(),
  /** file duration in seconds (saves a probe) */
  duration: z.number().finite().positive().optional(),
};
const oneMapping = (r: { at?: number; segments?: unknown[] }) => (r.at != null) !== (r.segments != null);
const mappingMessage = { message: "a media ref needs exactly one of at or segments" };

export const MulticamVideoRef = z
  .object(RefFields)
  .refine(oneMapping, mappingMessage)
  .refine((r) => r.file != null, { message: "a video ref needs a file" });

export const MulticamAudioRef = z
  .object({ ...RefFields, peaks: MulticamPeaks.optional() })
  .refine(oneMapping, mappingMessage)
  .refine((r) => r.file != null || r.peaks != null, { message: "audio needs a file, peaks or both" });

export const MulticamSpeaker = z.object({
  id: Slug,
  label: z.string().min(1).max(80),
  color: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/).optional(),
  track: z.string().min(1).max(120).optional(),
  kind: z.enum(["person", "screen"]).optional(),
  /** `screen` lanes: who shared it (informative only; lanes are never grouped by it) */
  owner: Slug.optional(),
  video: z.array(MulticamVideoRef).max(MULTICAM_LIMITS.videoRefs).optional(),
  audio: MulticamAudioRef.optional(),
});

export const Multicam = z
  .object({
    clock: z.string().min(1).max(120).optional(),
    speakers: z.array(MulticamSpeaker).min(1).max(MULTICAM_LIMITS.speakers),
  })
  .refine((m) => new Set(m.speakers.map((s) => s.id)).size === m.speakers.length, { message: "speaker ids must be unique" });

/** BL-163: at most this many muted ranges in one sidecar. */
export const MUTED_LIMIT = 2000;

/**
 * BL-163 — one stretch where the producer muted a speaker's microphone (`muted` of the timeline sidecar, PROTOCOL §6.2),
 * in deliverable seconds. `speaker` is a `multicam.speakers[].id`.
 */
export const MutedRange = z
  .object({ speaker: Slug, start: NonNeg, end: NonNeg })
  .refine((m) => m.end > m.start, { message: "end must be greater than start" });

export type MutedRange = z.infer<typeof MutedRange>;
export type MulticamSegment = z.infer<typeof MulticamSegment>;
export type MulticamPeaks = z.infer<typeof MulticamPeaks>;
export type MulticamVideoRef = z.infer<typeof MulticamVideoRef>;
export type MulticamAudioRef = z.infer<typeof MulticamAudioRef>;
export type MulticamSpeaker = z.infer<typeof MulticamSpeaker>;
export type Multicam = z.infer<typeof Multicam>;
