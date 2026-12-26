/**
 * Projects (EP-006 N1) — normative contract for the project manifest, the folder template, the asset naming
 * convention, classification, path confinement and discovery. Documented in docs/PROTOCOL.md §9.
 *
 * Kept out of schema.ts on purpose (the review protocol is unchanged). Pure functions; everything that touches the
 * disk takes an injectable fs so it can be tested without one.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

// ------------------------------------------------------------- manifest ----

/** Manifest file names, in order of precedence (`proyecto.json` wins when both exist). */
export const MANIFEST_FILES = ["proyecto.json", "frameback.project.json"] as const;
export const MANIFEST_KIND = "frameback.project" as const;
/** A larger manifest is invalid (the project is listed with `invalid manifest` and treated as without template). */
export const MAX_MANIFEST_BYTES = 256 * 1024;

export const LAYOUT_KEYS = ["raw", "context", "deliveries", "previous", "final", "workshop"] as const;
export type LayoutKey = (typeof LAYOUT_KEYS)[number];
export type ProjectLayout = Record<LayoutKey, string>;

/**
 * Folder names of the template (v1, BL-090). `layout` in the manifest may rename them. Every piece ALWAYS has its own
 * sub-folder: `<deliveries>/<piece>/` (current version + its assets and `review/`), `<deliveries>/<piece>/<previous>/`
 * (older versions) and `<final>/<piece>/` (approved copies). So `previous` is relative to a piece folder; the other keys
 * are relative to the project. Resolve piece folders with `pieceDirs`, locate a folder with `locateShowcaseDir`.
 */
export const DEFAULT_LAYOUT: Readonly<ProjectLayout> = Object.freeze({
  raw: "raw",
  context: "contexto",
  deliveries: "entregas",
  previous: "anteriores",
  final: "final",
  workshop: "edit",
});

/**
 * BL-104: inside a piece folder, `publicacion/` holds one sub-folder per publishing artifact (`cover-9x16/`,
 * `cover-4x5/`, `thumb-16x9/`, `post/`) with the current variants and their `review/` dirs. Previous rounds mirror the
 * tree: `<previous>/publicacion/<artifact>/`. Not a layout key (not renamable): additive, manifests stay valid.
 */
export const PUBLICATION_DIR = "publicacion";

/** Folder that holds Frameback's own state (logs, locks); never listed, never part of the layout. */
export const FRAMEBACK_DIR = ".frameback";

/** Lowercase ASCII words joined by single hyphens: `entrevista-calle`, `2`, `ia`. */
export const NAME_PART = "[a-z0-9]+(?:-[a-z0-9]+)*";
export const NAME_PART_RE = new RegExp(`^${NAME_PART}$`);

export const FORMATS = ["reel", "yt", "feed"] as const;
export type AssetFormat = (typeof FORMATS)[number];
export const ARTIFACTS = ["cover-9x16", "cover-4x5", "thumb-16x9", "post"] as const;
export type AssetArtifact = (typeof ARTIFACTS)[number];
/** Artifact key of a piece: the video (no suffix in the name) or one of ARTIFACTS. Used as key in `finals`. */
export type ArtifactKey = "video" | AssetArtifact;
export const ARTIFACT_KEYS: readonly ArtifactKey[] = ["video", ...ARTIFACTS];

/**
 * BL-109: the aspect ratio a video declares in its name (`…_<piece>_<ratio>_vNN.mp4`). Only videos and their same-stem
 * sidecars carry it; a publishing artifact never does (its own id already says its format). Optional: without it the
 * measured ratio of the file is used.
 */
export const ASPECT_RATIOS = ["9x16", "4x5", "16x9", "1x1"] as const;
export type AspectRatio = (typeof ASPECT_RATIOS)[number];

/** The aspect ratio of a size (2 % tolerance: 540x960 and 720x1280 are 9x16, 1080x1350 is 4x5); null for any other. */
export function ratioOfSize(width: number | null | undefined, height: number | null | undefined): AspectRatio | null {
  if (!width || !height || width <= 0 || height <= 0) return null;
  const r = width / height;
  for (const a of ASPECT_RATIOS) {
    const [w, h] = a.split("x").map(Number);
    if (Math.abs(r / (w / h) - 1) <= 0.02) return a;
  }
  return null;
}

/** BL-109: `ReviewBundle.aspect`. */
export interface AspectCheck {
  /** the ratio of the video's name; null when it has none */
  declared: AspectRatio | null;
  /** the ratio of the file's size (2 % tolerance); null when unknown or none of ASPECT_RATIOS */
  measured: AspectRatio | null;
  /** readable warnings (never blocking): name vs file, or a ratio change since the previous version */
  warnings: string[];
}

/** Compares the ratio a video's name declares with its measured size and with the previous version's name. Pure. */
export function checkAspect(name: string, width: number | null | undefined, height: number | null | undefined, previousName?: string | null): AspectCheck {
  const parsed = parseAssetName(name);
  const declared = parsed.ok ? parsed.asset.ratio : null;
  const measured = ratioOfSize(width, height);
  const warnings: string[] = [];
  if (declared && width && height && measured !== declared)
    warnings.push(`The name says ${declared} but the file measures ${width}x${height}${measured ? ` (${measured})` : ""}: rename it or render it at ${declared}.`);
  const prev = previousName ? parseAssetName(previousName) : null;
  const prevRatio = prev?.ok ? prev.asset.ratio : null;
  if (declared && prevRatio && prevRatio !== declared)
    warnings.push(`The ratio changed from ${prevRatio} (previous version) to ${declared}: one piece has one ratio; two ratios at once are two pieces.`);
  return { declared, measured, warnings };
}

/** A `…_<base>` without its trailing `_<ratio>` segment (`ia_calle_reel_9x16` → `ia_calle_reel`): versions compare by piece, not stem. */
export function stripRatio(base: string): string {
  return base.replace(new RegExp(`_(?:${ASPECT_RATIOS.join("|")})$`), "");
}

/** A piece id: `reel`, `yt`, `feed`, or `<format>-<N>-<slug>` when there are several pieces of one format. */
export const PIECE = `(?:${FORMATS.join("|")})(?:-[1-9][0-9]*-${NAME_PART})?`;
export const PIECE_RE = new RegExp(`^${PIECE}$`);

/** A path inside the project: relative, `/`-separated, no `..`/`.`/empty/dot segments, no `\`, NUL or control chars. */
function insideRelPathProblem(value: string): string | null {
  if (value === "") return "must not be empty";
  if (value.length > 512) return "is longer than 512 characters";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return "must not contain NUL or control characters";
  if (value.includes("\\")) return "must use '/' (no backslashes)";
  if (value.startsWith("/") || /^[a-zA-Z]:/.test(value)) return "must be a relative path inside the project (no absolute paths)";
  const segs = value.split("/");
  if (segs.some((s) => s === "..")) return "must be a relative path inside the project (no '..')";
  if (segs.some((s) => s === "" || s === ".")) return "must not contain empty or '.' segments";
  if (segs.some((s) => s.startsWith("."))) return "must not contain hidden ('.'-prefixed) segments";
  return null;
}

const InsideRelPath = z.string().superRefine((v, ctx) => {
  const p = insideRelPathProblem(v);
  if (p) ctx.addIssue({ code: "custom", message: p });
});

const IsoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "must be a date YYYY-MM-DD")
  .refine((s) => {
    const d = new Date(`${s}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, "is not a real calendar date");

const IsoDateTime = z.string().refine((s) => /^\d{4}-\d{2}-\d{2}T/.test(s) && !Number.isNaN(Date.parse(s)), "must be an ISO date-time");

export const ProjectLayoutSchema = z.object({
  raw: InsideRelPath.optional(),
  context: InsideRelPath.optional(),
  deliveries: InsideRelPath.optional(),
  previous: InsideRelPath.optional(),
  final: InsideRelPath.optional(),
  workshop: InsideRelPath.optional(),
});

export const ProjectPiece = z.looseObject({
  id: z.string().regex(PIECE_RE, "must be reel|yt|feed, or <format>-<N>-<slug> (e.g. reel-2-backstage)"),
  platforms: z.array(z.string().regex(NAME_PART_RE, "must be lowercase words joined by '-'")).max(20).optional(),
  /** display label */
  label: z.string().max(200).optional(),
});
export type ProjectPiece = z.infer<typeof ProjectPiece>;

/** Pointer to an approved final copy (written by "Approve as final", EP-006 §8.2). Paths relative to the project. */
export const FinalPointer = z.looseObject({
  file: InsideRelPath,
  from: InsideRelPath,
  at: IsoDateTime,
  /** subtitles copied next to the final, when the source had a `.srt` */
  srt: InsideRelPath.optional(),
  /** BL-132: SHA-256 (hex) of the approved bytes; absent in finals approved before it */
  sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
export type FinalPointer = z.infer<typeof FinalPointer>;

const FinalsOfPiece = z.partialRecord(z.enum(ARTIFACT_KEYS as [ArtifactKey, ...ArtifactKey[]]), FinalPointer);

/**
 * `proyecto.json` (alias `frameback.project.json`). Only what cannot be deduced from the disk: declared pieces and
 * final pointers. Unknown top-level keys are kept (forward compatible); known keys are validated strictly.
 */
export const ProjectManifest = z
  .looseObject({
    schemaVersion: z.literal(1),
    kind: z.literal(MANIFEST_KIND),
    /** display name; default = folder name */
    name: z.string().min(1).max(200).optional(),
    /** recording date */
    created: IsoDate.optional(),
    layout: ProjectLayoutSchema.optional(),
    pieces: z.array(ProjectPiece).max(100).optional(),
    finals: z.record(z.string().regex(PIECE_RE, "must be a piece id (reel|yt|feed or <format>-<N>-<slug>)"), FinalsOfPiece).optional(),
  })
  .superRefine((m, ctx) => {
    const ids = new Set<string>();
    for (const [i, p] of (m.pieces ?? []).entries()) {
      if (ids.has(p.id)) ctx.addIssue({ code: "custom", path: ["pieces", i, "id"], message: `duplicate piece id '${p.id}'` });
      ids.add(p.id);
    }
    const layout = resolveLayoutLoose(m.layout);
    // `previous` lives inside each piece folder, so it is not compared with the project-level folders
    const top = LAYOUT_KEYS.filter((k) => k !== "previous");
    const values = top.map((k) => layout[k]);
    for (const k of top) {
      const v = layout[k];
      if (values.filter((x) => x === v).length > 1)
        ctx.addIssue({ code: "custom", path: ["layout", k], message: `'${v}' is used by more than one layout folder` });
    }
    const prev = layout.previous.split("/");
    if (PIECE_RE.test(prev[0]) || prev.some((s) => s.toLowerCase() === "review"))
      ctx.addIssue({ code: "custom", path: ["layout", "previous"], message: `'${layout.previous}' cannot be a piece id or 'review' (it is a folder inside each piece folder)` });
  });
export type ProjectManifest = z.infer<typeof ProjectManifest>;

function resolveLayoutLoose(layout: Partial<Record<LayoutKey, string | undefined>> | undefined): ProjectLayout {
  const out = { ...DEFAULT_LAYOUT };
  for (const k of LAYOUT_KEYS) if (layout?.[k]) out[k] = layout[k]!;
  // compat (pre BL-090 manifests): `previous: "entregas/anteriores"` named the flat folder; it is now the name of the
  // folder inside each piece folder, so the deliveries prefix is dropped (the flat folder stays readable, see classify)
  if (out.previous.startsWith(`${out.deliveries}/`)) out.previous = out.previous.slice(out.deliveries.length + 1);
  return out;
}

/** The effective folder layout of a project (manifest overrides on top of DEFAULT_LAYOUT). */
export function resolveLayout(manifest: ProjectManifest | null | undefined): ProjectLayout {
  return resolveLayoutLoose(manifest?.layout);
}

/** The folders of one piece (BL-090): `entregas/<piece>`, `entregas/<piece>/anteriores`, `final/<piece>`. */
export interface PieceDirs {
  deliveries: string;
  previous: string;
  final: string;
}

export function pieceDirs(layout: ProjectLayout, piece: string): PieceDirs {
  return { deliveries: `${layout.deliveries}/${piece}`, previous: `${layout.deliveries}/${piece}/${layout.previous}`, final: `${layout.final}/${piece}` };
}

/** The flat folders of the pre BL-090 template (`entregas/`, `entregas/anteriores/`, `final/`): still read (legacy of the template). */
export function flatDirs(layout: ProjectLayout): PieceDirs {
  return { deliveries: layout.deliveries, previous: `${layout.deliveries}/${layout.previous}`, final: layout.final };
}

export type ShowcaseArea = keyof PieceDirs;

/** A showcase folder: which area, which piece (null = the flat legacy folder). */
export interface ShowcaseDir {
  /** project-relative folder */
  dir: string;
  area: ShowcaseArea;
  piece: string | null;
  /** BL-104: the folder of one artifact (`entregas/<piece>/publicacion/<artifact>/` or `…/anteriores/publicacion/<artifact>/`) */
  artifact?: AssetArtifact;
  /** BL-104: `publicacion/` itself (current or previous), which only holds the artifact folders */
  publicationRoot?: true;
}

/**
 * BL-104: where a piece's assets live — `publicacion/<artifact>/` (current variants) and `<previous>/publicacion/<artifact>/`
 * (previous rounds, same tree). Resolve with this, never by hand.
 */
export function publicationDirs(layout: ProjectLayout, piece: string): { root: string; previousRoot: string; current: Record<AssetArtifact, string>; previous: Record<AssetArtifact, string> } {
  const d = pieceDirs(layout, piece);
  const root = `${d.deliveries}/${PUBLICATION_DIR}`;
  const previousRoot = `${d.previous}/${PUBLICATION_DIR}`;
  const current = {} as Record<AssetArtifact, string>;
  const previous = {} as Record<AssetArtifact, string>;
  for (const a of ARTIFACTS) {
    current[a] = `${root}/${a}`;
    previous[a] = `${previousRoot}/${a}`;
  }
  return { root, previousRoot, current, previous };
}

/**
 * Where a project-relative FOLDER sits in the showcase, or null when it is not a showcase folder (a non-piece
 * sub-folder such as `entregas/muestras`, anything deeper, or outside the showcase). Pure, lexical.
 */
export function locateShowcaseDir(dirRel: string, layout: ProjectLayout = DEFAULT_LAYOUT): ShowcaseDir | null {
  const dir = dirRel.replace(/^\.\/+/, "").replace(/\/+$/, "");
  const flat = flatDirs(layout);
  if (dir === flat.deliveries) return { dir, area: "deliveries", piece: null };
  if (dir === flat.previous) return { dir, area: "previous", piece: null };
  if (dir === flat.final) return { dir, area: "final", piece: null };
  const roots: [string, "deliveries" | "final"][] = [
    [layout.deliveries, "deliveries"],
    [layout.final, "final"],
  ];
  roots.sort((a, b) => b[0].length - a[0].length); // a custom layout may nest one inside the other
  for (const [root, area] of roots) {
    if (!dir.startsWith(`${root}/`)) continue;
    const rest = dir.slice(root.length + 1);
    const piece = rest.split("/")[0];
    if (!PIECE_RE.test(piece)) return null;
    if (rest === piece) return { dir, area, piece };
    if (area === "deliveries" && rest === `${piece}/${layout.previous}`) return { dir, area: "previous", piece };
    if (area === "deliveries") {
      // BL-104: publicacion/<artifact>/ and <previous>/publicacion/<artifact>/
      const pub = publicationDirs(layout, piece);
      if (dir === pub.root) return { dir, area, piece, publicationRoot: true };
      if (dir === pub.previousRoot) return { dir, area: "previous", piece, publicationRoot: true };
      for (const a of ARTIFACTS) {
        if (dir === pub.current[a]) return { dir, area, piece, artifact: a };
        if (dir === pub.previous[a]) return { dir, area: "previous", piece, artifact: a };
      }
    }
    return null;
  }
  return null;
}

/**
 * BL-104: every folder where a piece's files (video or assets) can sit — `entregas/<piece>/`, its `anteriores/` and the
 * publication folders (current and previous) of `artifact` (all of them when omitted). Old layout first, new after.
 */
export function pieceSearchDirs(layout: ProjectLayout, piece: string, artifact?: string): string[] {
  const d = pieceDirs(layout, piece);
  const pub = publicationDirs(layout, piece);
  const arts = ARTIFACTS.filter((a) => !artifact || a === artifact);
  // the flat folders (before BL-090) are the third accepted layout: files there are matched by name (the piece is in it)
  const flat = flatDirs(layout);
  return [d.deliveries, d.previous, ...arts.map((a) => pub.current[a]), ...arts.map((a) => pub.previous[a]), flat.deliveries, flat.previous];
}

/**
 * Rank of the layout a project file sits in (newest wins when the same name is in two): publicacion/ (3), the piece
 * folder (2), the flat folders before BL-090 (1). Pure, lexical.
 */
export function layoutRank(relPath: string, layout: ProjectLayout = DEFAULT_LAYOUT): number {
  const dir = relPath.includes("/") ? relPath.slice(0, relPath.lastIndexOf("/")) : "";
  const loc = locateShowcaseDir(dir, layout);
  if (!loc || loc.piece === null) return 1;
  return loc.artifact || loc.publicationRoot ? 3 : 2;
}

/** The bit of the fs `listShowcaseDirs` needs (lstat-like entries; symlinks reported as such). */
export interface ReaddirFs {
  readdir(dir: string): Promise<DirEntryLike[]>;
}

/**
 * Every showcase folder of a project that could hold files: the flat legacy ones (always listed, the caller copes
 * with missing ones) and, for each piece sub-folder that exists (`entregas/<piece>/`, `final/<piece>/`; real dirs, no
 * symlinks), its folders. Sorted, without duplicates.
 */
export async function listShowcaseDirs(projectAbs: string, layout: ProjectLayout, fs: ReaddirFs = nodeDiscoverFs): Promise<ShowcaseDir[]> {
  const flat = flatDirs(layout);
  const out = new Map<string, ShowcaseDir>();
  for (const area of ["deliveries", "previous", "final"] as const) out.set(flat[area], { dir: flat[area], area, piece: null });
  const piecesIn = async (rel: string): Promise<string[]> => {
    const r = await safeResolve(projectAbs, rel);
    if (!r.ok) return [];
    try {
      return (await fs.readdir(r.abs)).filter((e) => e.isDirectory() && !e.isSymbolicLink() && PIECE_RE.test(e.name)).map((e) => e.name);
    } catch {
      return [];
    }
  };
  for (const p of await piecesIn(layout.deliveries)) {
    const d = pieceDirs(layout, p);
    out.set(d.deliveries, { dir: d.deliveries, area: "deliveries", piece: p });
    out.set(d.previous, { dir: d.previous, area: "previous", piece: p });
    // BL-104: the publication folders that exist (`publicacion/` and `<previous>/publicacion/`, with their artifact folders)
    const pub = publicationDirs(layout, p);
    for (const [root, area] of [[pub.root, "deliveries"], [pub.previousRoot, "previous"]] as const) {
      const r = await safeResolve(projectAbs, root);
      if (!r.ok) continue;
      let names: DirEntryLike[];
      try {
        names = await fs.readdir(r.abs);
      } catch {
        continue;
      }
      out.set(root, { dir: root, area, piece: p, publicationRoot: true });
      for (const e of names) {
        if (!e.isDirectory() || e.isSymbolicLink() || !(ARTIFACTS as readonly string[]).includes(e.name)) continue;
        const a = e.name as AssetArtifact;
        const dir = area === "deliveries" ? pub.current[a] : pub.previous[a];
        out.set(dir, { dir, area, piece: p, artifact: a });
      }
    }
  }
  for (const p of await piecesIn(layout.final)) {
    const d = pieceDirs(layout, p).final;
    out.set(d, { dir: d, area: "final", piece: p });
  }
  return [...out.values()].sort((a, b) => (a.dir < b.dir ? -1 : a.dir > b.dir ? 1 : 0));
}

export type ManifestParse = { ok: true; manifest: ProjectManifest } | { ok: false; reason: string };

/** Parses manifest bytes/text. Never throws; `reason` is readable and never contains absolute paths. */
export function parseManifest(input: string | Uint8Array): ManifestParse {
  const size = typeof input === "string" ? Buffer.byteLength(input, "utf8") : input.byteLength;
  if (size > MAX_MANIFEST_BYTES) return { ok: false, reason: `manifest is larger than ${MAX_MANIFEST_BYTES / 1024} KB (${Math.ceil(size / 1024)} KB)` };
  const text = typeof input === "string" ? input : Buffer.from(input).toString("utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^﻿/, ""));
  } catch (e) {
    return { ok: false, reason: `manifest is not valid JSON (${(e as Error).message})` };
  }
  const res = ProjectManifest.safeParse(raw);
  if (res.success) return { ok: true, manifest: res.data };
  const issues = res.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
  return { ok: false, reason: `invalid manifest: ${issues.join("; ")}` };
}

// -------------------------------------------------------- asset naming ----

/**
 * Normative file-name pattern (PROTOCOL §9.3):
 *   <topic>_<situation>_<format>[_<ratio>|_<artifact>][_<variant>]_<vNN|final>.<ext>
 * Named groups: topic, situation, format, ratio, artifact, variant, version, ext. Ratio and artifact are exclusive (BL-109).
 */
export const ASSET_NAME_RE = new RegExp(
  `^(?<topic>${NAME_PART})_(?<situation>${NAME_PART})_(?<format>${PIECE})` +
    `(?:_(?<ratio>${ASPECT_RATIOS.join("|")})|_(?<artifact>${ARTIFACTS.join("|")}))?(?:_(?<variant>[a-z])(?=_v[0-9]))?_(?<version>v[0-9]{2,}|final)` +
    `\\.(?<ext>[a-z0-9]+(?:\\.[a-z0-9]+)*)$`,
);

/** Sidecars that travel with a video (same stem): `.srt`, `.timeline.json`, `.script.json`. */
export type SidecarKind = "srt" | "timeline" | "script";
export type MediaKind = "video" | "image" | "audio" | "text" | "subtitle" | "pdf" | "data" | "other";

export interface AssetName {
  /** the full file name */
  name: string;
  topic: string;
  situation: string;
  /** piece id: `reel`, `reel-2-backstage` */
  piece: string;
  format: AssetFormat;
  /** N of `<format>-<N>-<slug>`; null for a single piece of the format */
  pieceNumber: number | null;
  pieceSlug: string | null;
  artifact: ArtifactKey;
  /** BL-109: the aspect ratio the name declares (videos and their sidecars only); null when the name has none */
  ratio: AspectRatio | null;
  /** one letter `a`–`z`; variants of one round share the version */
  variant: string | null;
  /** NN of `_vNN`; null when `final` */
  version: number | null;
  final: boolean;
  /** everything after the first dot: `mp4`, `srt`, `timeline.json` */
  ext: string;
  sidecar: SidecarKind | null;
  mediaKind: MediaKind;
  /**
   * the SERIES KEY (PROTOCOL §9.3; historical field name `base`, not the `<topic>_<situation>` base of the one-base rule):
   * the name without the version, the ratio (BL-109) and the extension: `ia_entrevista-calle_reel-2-backstage_cover-9x16_b`.
   * Versions of one piece share it with or without the ratio (`…_reel_v03` → `…_reel_9x16_v04` is one series).
   */
  base: string;
  /** the name without the extension (literal: keeps the ratio) */
  stem: string;
}

export type AssetNameParse = { ok: true; asset: AssetName } | { ok: false; code: AssetNameProblem; reason: string };
export type AssetNameProblem =
  | "empty"
  | "uppercase"
  | "accent"
  | "enye"
  | "invalid_char"
  | "no_extension"
  | "bad_extension"
  | "too_few_parts"
  | "too_many_parts"
  | "bad_part"
  | "unknown_format"
  | "piece_needs_slug"
  | "bad_piece"
  | "unknown_artifact"
  | "ratio_with_artifact"
  | "bad_variant"
  | "variant_on_final"
  | "bad_version";

const VIDEO_EXT = new Set(["mp4", "mov", "m4v", "webm", "mkv"]);
const IMAGE_EXT = new Set(["jpg", "jpeg", "png", "webp", "gif", "heic", "heif"]);
const AUDIO_EXT = new Set(["m4a", "mp3", "wav", "aac", "caf", "ogg", "opus"]);
const TEXT_EXT = new Set(["md", "txt"]);
const SUB_EXT = new Set(["srt", "vtt"]);

/** Coarse media kind from a file name (last extension), for icons and preview decisions. */
export function mediaKindOf(name: string): MediaKind {
  const lower = name.toLowerCase();
  if (lower.endsWith(".timeline.json") || lower.endsWith(".script.json") || lower.endsWith(".json")) return "data";
  const ext = lower.includes(".") ? lower.slice(lower.lastIndexOf(".") + 1) : "";
  if (VIDEO_EXT.has(ext)) return "video";
  if (IMAGE_EXT.has(ext)) return "image";
  if (AUDIO_EXT.has(ext)) return "audio";
  if (TEXT_EXT.has(ext)) return "text";
  if (SUB_EXT.has(ext)) return "subtitle";
  if (ext === "pdf") return "pdf";
  return "other";
}

function fail(code: AssetNameProblem, reason: string): AssetNameParse {
  return { ok: false, code, reason };
}

/**
 * Parses a file name against the naming convention. Readable reasons, in English, for `frameback check` and the UI.
 * Frameback never renames: whoever writes the files (the producer agent or the user) fixes the name.
 */
export function parseAssetName(name: string): AssetNameParse {
  if (!name) return fail("empty", "empty file name");
  if (/[A-Z]/.test(name)) return fail("uppercase", "uppercase letters are not allowed; use lowercase");
  if (/[ñÑ]/.test(name) || /ñ/i.test(name.normalize("NFD")) && /[ñÑ]/.test(name.normalize("NFC")))
    return fail("enye", "'ñ' is not allowed; write 'n'");
  if (/[̀-ͯ]/.test(name.normalize("NFD"))) return fail("accent", "accents are not allowed; use plain letters (a, e, i, o, u)");
  const bad = name.match(/[^a-z0-9_.-]/);
  if (bad) return fail("invalid_char", `character '${bad[0] === " " ? "space" : bad[0]}' is not allowed; use a-z, 0-9, '-' inside a part and '_' between parts`);
  const dot = name.indexOf(".");
  if (dot <= 0) return fail("no_extension", "missing file extension");
  const stem = name.slice(0, dot);
  const ext = name.slice(dot + 1);
  if (!/^[a-z0-9]+(?:\.[a-z0-9]+)*$/.test(ext)) return fail("bad_extension", `bad extension '.${ext}'`);

  const parts = stem.split("_");
  if (parts.length < 4) return fail("too_few_parts", "expected <topic>_<situation>_<format>[_<ratio>|_<artifact>][_<variant>]_<vNN|final>");
  const ratioPart = parts.slice(3).find((x) => (ASPECT_RATIOS as readonly string[]).includes(x));
  const artifactPart = parts.slice(3).find((x) => (ARTIFACTS as readonly string[]).includes(x));
  if (ratioPart && artifactPart)
    return fail("ratio_with_artifact", `a '${artifactPart}' file never carries a ratio (its id already says its format); drop '_${ratioPart}'`);
  if (parts.length > 6) return fail("too_many_parts", "too many '_'-separated parts; use '-' inside a part");
  for (const [i, p] of parts.entries()) {
    if (!NAME_PART_RE.test(p))
      return fail("bad_part", `part ${i + 1} ('${p}') must be lowercase words joined by single '-' (no leading/trailing/double '-')`);
  }
  const [topic, situation, piece, ...rest] = parts;
  const versionPart = rest.pop()!;

  const fmt = piece.split("-")[0];
  if (!(FORMATS as readonly string[]).includes(fmt)) return fail("unknown_format", `unknown format '${fmt}'; expected one of ${FORMATS.join(", ")}`);
  if (!PIECE_RE.test(piece)) {
    if (/^[a-z]+-[0-9]+$/.test(piece))
      return fail("piece_needs_slug", `'${piece}' needs a slug after the number (e.g. '${piece}-backstage'); several pieces of one format are <format>-<N>-<slug>`);
    return fail("bad_piece", `bad piece '${piece}'; expected ${fmt} or ${fmt}-<N>-<slug> (e.g. ${fmt}-2-backstage)`);
  }

  let artifact: ArtifactKey = "video";
  let variant: string | null = null;
  let ratio: AspectRatio | null = null;
  for (const [i, r] of rest.entries()) {
    if ((ASPECT_RATIOS as readonly string[]).includes(r)) {
      if (artifact !== "video") return fail("ratio_with_artifact", `a '${artifact}' file never carries a ratio (its id already says its format); drop '_${r}'`);
      if (i !== 0) return fail("bad_part", `the ratio goes right after the piece (…_${piece}_${r}_v01)`);
      ratio = r as AspectRatio;
      continue;
    }
    const isArtifact = (ARTIFACTS as readonly string[]).includes(r);
    if (isArtifact && ratio !== null) return fail("ratio_with_artifact", `a '${r}' file never carries a ratio (its id already says its format); drop '_${ratio}'`);
    if (isArtifact && artifact === "video" && variant === null) artifact = r as AssetArtifact;
    else if (isArtifact && variant !== null) return fail("unknown_artifact", "the artifact goes before the variant letter (…_cover-9x16_b_v02)");
    else if (isArtifact) return fail("unknown_artifact", "only one artifact is allowed");
    else if (/^[a-z]$/.test(r) && variant === null) variant = r;
    else if (/^[a-z]$/.test(r)) return fail("bad_variant", "only one variant letter is allowed");
    else if (r.length === 1) return fail("bad_variant", `variant '${r}' must be one letter a-z`);
    else return fail("unknown_artifact", `unknown artifact '${r}'; expected one of ${ARTIFACTS.join(", ")} (or a one-letter variant)`);
  }

  let version: number | null = null;
  let isFinal = false;
  if (versionPart === "final") isFinal = true;
  else if (/^v[0-9]{2,}$/.test(versionPart)) version = Number(versionPart.slice(1));
  else if (/^v[0-9]$/.test(versionPart)) return fail("bad_version", `version '${versionPart}' needs two digits (e.g. v0${versionPart.slice(1)})`);
  else return fail("bad_version", `last part must be vNN (two digits, e.g. v07) or 'final', got '${versionPart}'`);

  if (isFinal && variant !== null)
    return fail("variant_on_final", `a final drops the variant letter; rename '_${variant}_final' to '_final' (e.g. …_cover-9x16_final.jpg)`);

  const m = ASSET_NAME_RE.exec(name);
  /* c8 ignore next */ if (!m) return fail("bad_part", "name does not match the convention");

  const pm = /^([a-z]+)(?:-([0-9]+)-(.+))?$/.exec(piece)!;
  const sidecar: SidecarKind | null = ext === "srt" ? "srt" : ext === "timeline.json" ? "timeline" : ext === "script.json" ? "script" : null;
  const base = parts.slice(0, -1).filter((p, i) => !(i === 3 && ratio !== null)).join("_");
  return {
    ok: true,
    asset: {
      name,
      topic,
      situation,
      piece,
      format: pm[1] as AssetFormat,
      pieceNumber: pm[2] ? Number(pm[2]) : null,
      pieceSlug: pm[3] ?? null,
      artifact,
      ratio,
      variant,
      version,
      final: isFinal,
      ext,
      sidecar,
      mediaKind: mediaKindOf(name),
      base,
      stem,
    },
  };
}

/**
 * Name of the approved copy of a versioned asset (EP-006 §8.2): the version becomes `final` and the variant letter is
 * dropped (`…_cover-9x16_b_v02.jpg` → `…_cover-9x16_final.jpg`), so every variant of a round competes for one final.
 */
export function finalNameOf(asset: Pick<AssetName, "topic" | "situation" | "piece" | "artifact" | "ext"> & { ratio?: AspectRatio | null }): string {
  // BL-109: the final keeps the video's ratio (`…_reel_9x16_final.mp4`)
  const art = asset.artifact === "video" ? (asset.ratio ? `_${asset.ratio}` : "") : `_${asset.artifact}`;
  return `${asset.topic}_${asset.situation}_${asset.piece}${art}_final.${asset.ext}`;
}

/** Folder name of a project of the template: `YYYY-MM-DD_<topic>_<situation>` (recording date). */
export const PROJECT_FOLDER_RE = new RegExp(`^(?<date>\\d{4}-\\d{2}-\\d{2})_(?<topic>${NAME_PART})_(?<situation>${NAME_PART})$`);

export type ProjectFolderParse =
  | { ok: true; date: string; topic: string; situation: string }
  | { ok: false; reason: string };

/** Validates a project folder name (used when creating projects, EP-005). */
export function parseProjectFolderName(name: string): ProjectFolderParse {
  if (/[A-Z]/.test(name)) return { ok: false, reason: "uppercase letters are not allowed; use lowercase" };
  if (/[ñÑ]/.test(name)) return { ok: false, reason: "'ñ' is not allowed; write 'n'" };
  if (/[̀-ͯ]/.test(name.normalize("NFD"))) return { ok: false, reason: "accents are not allowed" };
  const m = PROJECT_FOLDER_RE.exec(name);
  if (!m) return { ok: false, reason: "expected YYYY-MM-DD_<topic>_<situation> (lowercase words joined by '-')" };
  const date = m.groups!.date;
  if (!IsoDate.safeParse(date).success) return { ok: false, reason: `'${date}' is not a real calendar date` };
  return { ok: true, date, topic: m.groups!.topic, situation: m.groups!.situation };
}

// --------------------------------------------------------- classification ----

/**
 * Where a file of a project belongs (EP-006 §4, §7, BL-090):
 * - `current`: a versioned (`_vNN`) name of piece P directly in `entregas/P/`; `previous`: same in
 *   `entregas/P/anteriores/`; `final`: a `_final` name of piece P directly in `final/P/`. The flat folders of the pre
 *   BL-090 template (`entregas/`, `entregas/anteriores/`, `final/`) are still read the same way (legacy of the template);
 * - the piece folders themselves are `other` (navigation);
 * - `unclassified`: anything else in that showcase (bad name, a name of another piece, `_final` outside `final/`,
 *   non-piece sub-folders such as `entregas/muestras/`, deeper folders) — shown, never hidden;
 * - `workshop`: under `edit/` (the agent's workshop, folded);
 * - `raw` / `context`: the user's material (originals do not follow the convention);
 * - `hidden`: dot-files and dot-dirs (`.frameback/`, `final/.previous/`), `*.part`, `review/` dirs, `.timeline.json`
 *   and `.script.json` sidecars — never listed;
 * - `other`: the rest (project files such as `brief.md`, `guion.md`, the manifest, loose files at the project root).
 */
export type AssetClass = "current" | "previous" | "final" | "unclassified" | "workshop" | "raw" | "context" | "hidden" | "other";

export interface Classification {
  class: AssetClass;
  /** parsed name, when it follows the convention */
  asset?: AssetName;
  /** why it is `unclassified` */
  reason?: string;
  /** the showcase folder the file sits in (BL-090), when it is one; `piece: null` = a flat legacy folder */
  showcase?: ShowcaseDir;
}

export interface ClassifyOptions {
  layout?: ProjectLayout;
  /** `none` (legacy, without manifest) additionally treats an upper-case `RAW/` as raw */
  template?: "v1" | "none";
}

function under(rel: string, dir: string): boolean {
  return rel === dir || rel.startsWith(`${dir}/`);
}

/** Classifies a file by its path relative to the project root (`/`-separated) and its name. Pure. */
export function classify(relPath: string, opts: ClassifyOptions = {}): Classification {
  const layout = opts.layout ?? DEFAULT_LAYOUT;
  const rel = relPath.replace(/^\.\/+/, "").replace(/\/+$/, "");
  const segs = rel.split("/");
  const name = segs[segs.length - 1] ?? "";
  // hidden rules ignore case and Unicode normalisation (L2): APFS opens `REVIEW/` or `x.SCRIPT.JSON` as the same file
  const low = segs.map((s) => s.normalize("NFC").toLowerCase());
  const lname = low[low.length - 1] ?? "";
  if (low.some((s) => s.startsWith(".")) || lname.endsWith(".part") || low.slice(0, -1).includes("review") || lname === "review")
    return { class: "hidden" };
  if (lname.endsWith(".timeline.json") || lname.endsWith(".script.json")) return { class: "hidden" };

  const parsed = parseAssetName(name);
  const asset = parsed.ok ? parsed.asset : undefined;
  const nameReason = parsed.ok ? undefined : parsed.reason;

  const showcaseRoot = [layout.deliveries, layout.final].sort((a, b) => b.length - a.length).find((d) => under(rel, d));
  if (showcaseRoot !== undefined && rel !== showcaseRoot) {
    if (locateShowcaseDir(rel, layout)) return { class: "other" }; // a piece folder (or its `anteriores/`)
    const dir = segs.slice(0, -1).join("/");
    const loc = locateShowcaseDir(dir, layout);
    if (!loc) {
      const first = rel.slice(showcaseRoot.length + 1).split("/")[0];
      const why = PIECE_RE.test(first)
        ? `not directly inside ${showcaseRoot}/${first}/${showcaseRoot === layout.deliveries ? ` or ${showcaseRoot}/${first}/${layout.previous}/` : ""}`
        : `'${first}' is not a piece folder (${showcaseRoot}/<piece>/: reel, yt, feed or <format>-<N>-<slug>)`;
      return { class: "unclassified", asset, reason: why };
    }
    const cls: AssetClass = loc.area === "deliveries" ? "current" : loc.area;
    if (loc.publicationRoot)
      return { class: "unclassified", asset, reason: `put it in ${loc.dir}/<${ARTIFACTS.join("|")}>/, one folder per asset type`, showcase: loc };
    if (!asset) return { class: "unclassified", reason: nameReason, showcase: loc };
    if (loc.artifact && asset.artifact !== loc.artifact && !asset.final) {
      const home = asset.artifact === "video" ? pieceDirs(layout, asset.piece)[loc.area] : publicationDirs(layout, asset.piece)[loc.area === "previous" ? "previous" : "current"][asset.artifact];
      return { class: "unclassified", asset, reason: `${asset.artifact === "video" ? "a video" : `a '${asset.artifact}' file`} belongs in ${home}/, not ${loc.dir}/`, showcase: loc };
    }
    if (cls === "final" && !asset.final) return { class: "unclassified", asset, reason: "only '_final' names belong in the final folder", showcase: loc };
    if (cls !== "final" && asset.final) return { class: "unclassified", asset, reason: "a '_final' name belongs in the final folder", showcase: loc };
    if (loc.piece !== null && asset.piece !== loc.piece)
      return { class: "unclassified", asset, reason: `a file of piece '${asset.piece}' belongs in ${pieceDirs(layout, asset.piece)[loc.area]}/, not ${loc.dir}/`, showcase: loc };
    return { class: cls, asset, showcase: loc };
  }
  if (under(rel, layout.workshop)) return { class: "workshop", asset };
  if (under(rel, layout.raw) || (opts.template === "none" && under(rel, "RAW"))) return { class: "raw", asset };
  if (under(rel, layout.context)) return { class: "context", asset };
  return { class: "other", asset };
}

/**
 * May this project file be opened for review (BL-044, BL-086, BL-090)? Lexical and pure; the server adds the fs checks
 * (exists, regular file, no symlink anywhere in the path).
 * - Every project: a current or previous video named by the convention (never `_final`, never a sidecar).
 * - Every project: a video with a free name that carries a version (`reel_v6.mp4`, `legacyVersionOf`) directly in a
 *   piece folder (`entregas/<piece>/` or its `anteriores/`): what `adopt` moved there (it never renames).
 * - Legacy projects (`template: "none"`) also: any video with a free name directly inside the project root, the
 *   workshop (`edit/`), the deliveries or the previous folders. Never `raw/`/`RAW/`, context, final, `review/`, dot-files,
 *   sub-folders of those (`edit/_reemplazados/`, `edit/work_preview/`) or a non-video extension.
 */
export function isReviewableVideo(relPath: string, opts: ClassifyOptions = {}): boolean {
  const lex = checkRelPath(relPath);
  if (!lex.ok || lex.rel === "") return false;
  const name = lex.segments[lex.segments.length - 1];
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || !VIDEO_EXT.has(name.slice(dot + 1).toLowerCase())) return false;
  const cls = classify(lex.rel, opts);
  if (cls.class === "hidden") return false;
  const a = cls.asset;
  if ((cls.class === "current" || cls.class === "previous") && a && !a.sidecar && a.artifact === "video" && !a.final) return true;
  if (a?.final) return false; // an approved `_final` copy is never reviewed
  const layout = opts.layout ?? DEFAULT_LAYOUT;
  const dir = lex.segments.slice(0, -1).join("/");
  const loc = locateShowcaseDir(dir, layout);
  if (!a && cls.class === "unclassified" && loc?.piece && loc.area !== "final" && !loc.artifact && !loc.publicationRoot && legacyVersionOf(name) !== null) return true;
  if (opts.template !== "none") return false;
  if (dir !== "" && dir !== layout.workshop && !(loc && loc.area !== "final")) return false;
  return cls.class === "workshop" || cls.class === "other" || cls.class === "unclassified";
}

/** Version of a free (legacy) name: `reel_v6.mp4` → 6, `preview_madre_v3.mp4` → 3, `reel_v6_voz.mp4` → null. */
export function legacyVersionOf(name: string): number | null {
  const stem = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name;
  const m = /(?:^|[_\-\s])v(\d{1,4})$/i.exec(stem);
  return m ? Number(m[1]) : null;
}

// ----------------------------------------------------------- confinement ----

export type SafePathProblem =
  | "absolute"
  | "traversal"
  | "encoded"
  | "nul"
  | "backslash"
  | "empty_segment"
  | "outside_root"
  | "not_found"
  | "unreadable";

export type SafeRel = { ok: true; rel: string; segments: string[] } | { ok: false; code: SafePathProblem; reason: string };

function decodeRepeatedly(s: string): string {
  let cur = s;
  for (let i = 0; i < 3 && cur.includes("%"); i++) {
    try {
      const next = decodeURIComponent(cur);
      if (next === cur) break;
      cur = next;
    } catch {
      break;
    }
  }
  return cur;
}

/**
 * Lexical check of a path that must stay inside a root: relative, `/`-separated, no `..` (also URL-encoded, up to
 * three decoding rounds), no `.` or empty segments, no NUL/control characters, no `\`. `""` is the root itself.
 */
export function checkRelPath(rel: string): SafeRel {
  if (typeof rel !== "string") return { ok: false, code: "traversal", reason: "path must be a string" };
  if (rel.includes("\u0000")) return { ok: false, code: "nul", reason: "path contains a NUL byte" };
  // eslint-disable-next-line no-control-regex
  if (/[\u0001-\u001f\u007f]/.test(rel)) return { ok: false, code: "nul", reason: "path contains control characters" };
  if (rel.includes("\\")) return { ok: false, code: "backslash", reason: "path contains a backslash" };
  if (rel.startsWith("/") || /^[a-zA-Z]:/.test(rel) || rel.startsWith("~")) return { ok: false, code: "absolute", reason: "absolute paths are not allowed" };
  if (rel === "") return { ok: true, rel: "", segments: [] };
  const segments = rel.split("/");
  for (const s of segments) {
    if (s === "..") return { ok: false, code: "traversal", reason: "'..' is not allowed" };
    if (s === "" || s === ".") return { ok: false, code: "empty_segment", reason: "empty or '.' path segments are not allowed" };
    const d = decodeRepeatedly(s);
    if (d !== s && (d === ".." || d === "." || d.includes("/") || d.includes("\\") || d.includes("\u0000")))
      return { ok: false, code: "encoded", reason: "URL-encoded traversal is not allowed" };
  }
  return { ok: true, rel: segments.join("/"), segments };
}

/** The bit of the fs `safeResolve` needs. */
export interface RealpathFs {
  realpath(p: string): Promise<string>;
}

export interface SafeResolveOptions {
  /** default true. false: the target may not exist yet (writes); its deepest existing ancestor is checked instead */
  mustExist?: boolean;
  fs?: RealpathFs;
}

export type SafeResolve =
  | { ok: true; abs: string; rel: string }
  | { ok: false; code: SafePathProblem; reason: string; status: 400 | 403 | 404 };

const defaultRealpathFs: RealpathFs = { realpath: (p) => fsp.realpath(p) };

function isInside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}

/**
 * Resolves `rel` (relative to `root`) to an absolute real path that stays inside the real `root`. Rejects absolute
 * paths, `..` (also encoded), NUL, `\`, empty segments, and symlinks whose target leaves the root (compared with
 * `realpath`). Pass a project directory as `root` to confine to a project. Reasons never contain absolute paths.
 * Callers that then open the file should use O_NOFOLLOW where possible and re-validate the parent before a rename.
 */
export async function safeResolve(root: string, rel: string, opts: SafeResolveOptions = {}): Promise<SafeResolve> {
  const lex = checkRelPath(rel);
  if (!lex.ok) return { ...lex, status: 400 };
  const fs = opts.fs ?? defaultRealpathFs;
  let rootReal: string;
  try {
    rootReal = await fs.realpath(root);
  } catch {
    return { ok: false, code: "unreadable", reason: "root is not accessible", status: 404 };
  }
  const joined = path.join(rootReal, ...lex.segments);
  let probe = joined;
  const missing: string[] = [];
  for (;;) {
    try {
      const real = await fs.realpath(probe);
      if (!isInside(rootReal, real)) return { ok: false, code: "outside_root", reason: "path leaves the root (symlink)", status: 403 };
      if (missing.length && opts.mustExist !== false) return { ok: false, code: "not_found", reason: "not found", status: 404 };
      const abs = missing.length ? path.join(real, ...missing.reverse()) : real;
      return { ok: true, abs, rel: lex.rel };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return { ok: false, code: "unreadable", reason: "path is not accessible", status: 403 };
      if (opts.mustExist !== false) return { ok: false, code: "not_found", reason: "not found", status: 404 };
      if (probe === rootReal) return { ok: false, code: "unreadable", reason: "root is not accessible", status: 404 };
      missing.push(path.basename(probe));
      probe = path.dirname(probe);
    }
  }
}

// -------------------------------------------------------------- discovery ----

export interface DirEntryLike {
  name: string;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface StatLike {
  size: number;
  mtimeMs: number;
  /** optional for test doubles: absent = a regular file */
  isFile?(): boolean;
}

/** The bit of the fs `discover` needs. `readdir` must not follow symlinks (report them as symlinks); `stat` is lstat. */
export interface DiscoverFs {
  readdir(dir: string): Promise<DirEntryLike[]>;
  lstat(p: string): Promise<StatLike>;
  readFile(p: string): Promise<Uint8Array | string>;
}

export const nodeDiscoverFs: DiscoverFs = {
  readdir: (dir) => fsp.readdir(dir, { withFileTypes: true }),
  lstat: (p) => fsp.lstat(p),
  readFile: (p) => fsp.readFile(p),
};

export const DISCOVER_LIMITS = Object.freeze({ maxDepth: 5, maxDirs: 20_000, maxMs: 2_000 });
/** Directory names never descended into (besides every dot-dir). */
export const DISCOVER_SKIP = new Set(["node_modules"]);
const HEURISTIC_FILES = ["brief.md", "guion.md"];
const HEURISTIC_DIRS = ["raw", "RAW", "edit"];
const HEURISTIC_RAW_DIRS = ["raw", "RAW"];

export interface DiscoveredProject {
  /** path relative to the discovery root, `/`-separated (never absolute) */
  path: string;
  /** manifest `name`, else the folder name */
  name: string;
  /** `v1` = valid manifest; `none` = legacy (heuristic) or invalid manifest */
  template: "v1" | "none";
  /** manifest file found (`proyecto.json` | `frameback.project.json`), null for heuristic projects */
  manifestFile: string | null;
  manifest: ProjectManifest | null;
  /** set when a manifest exists but is invalid (chip `invalid manifest`) */
  manifestError: string | null;
  layout: ProjectLayout;
  /** depth below the root (1 = direct child) */
  depth: number;
  /**
   * Max mtime (ms) of the manifest, the deliveries and final folders, when known. The server index adds the
   * `events.ndjson` of the project's reviews (EP-006 §3).
   */
  activityMs: number | null;
}

export interface DiscoverOptions {
  fs?: DiscoverFs;
  maxDepth?: number;
  maxDirs?: number;
  maxMs?: number;
  now?: () => number;
}

export interface DiscoverResult {
  projects: DiscoveredProject[];
  /** a budget (dirs or time) ran out: the list is partial */
  truncated: boolean;
  dirsVisited: number;
  /** directories that could not be read (relative paths + errno code); the root itself → `rootError` */
  skipped: { path: string; code: string }[];
  rootError: string | null;
}

/**
 * Walks `root` looking for projects (EP-006 §3): depth ≤ maxDepth, budget of directories and time, ignores dot-dirs and
 * `node_modules`, never follows symlinks, never descends into a project (no nested projects). The root itself is a
 * container, not a project. Pure apart from the injected fs.
 */
export async function discover(root: string, opts: DiscoverOptions = {}): Promise<DiscoverResult> {
  const fs = opts.fs ?? nodeDiscoverFs;
  const maxDepth = opts.maxDepth ?? DISCOVER_LIMITS.maxDepth;
  const maxDirs = opts.maxDirs ?? DISCOVER_LIMITS.maxDirs;
  const maxMs = opts.maxMs ?? DISCOVER_LIMITS.maxMs;
  const now = opts.now ?? (() => Date.now());
  const started = now();
  const result: DiscoverResult = { projects: [], truncated: false, dirsVisited: 0, skipped: [], rootError: null };

  const childDirs = (entries: DirEntryLike[]) =>
    entries
      .filter((e) => e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith(".") && !DISCOVER_SKIP.has(e.name))
      .map((e) => e.name)
      .sort();

  let rootEntries: DirEntryLike[];
  try {
    rootEntries = await fs.readdir(root);
  } catch (e) {
    result.rootError = `root is not accessible (${(e as NodeJS.ErrnoException).code ?? "error"})`;
    return result;
  }
  result.dirsVisited = 1;
  let queue: { rel: string; depth: number }[] = childDirs(rootEntries).map((n) => ({ rel: n, depth: 1 }));

  while (queue.length) {
    const next: typeof queue = [];
    for (const item of queue) {
      if (result.dirsVisited >= maxDirs || now() - started > maxMs) {
        result.truncated = true;
        return finish(result);
      }
      const abs = path.join(root, ...item.rel.split("/"));
      let entries: DirEntryLike[];
      try {
        entries = await fs.readdir(abs);
      } catch (e) {
        result.skipped.push({ path: item.rel, code: (e as NodeJS.ErrnoException).code ?? "error" });
        continue;
      }
      result.dirsVisited++;
      // A git repository (`.git` dir in a checkout, file in a worktree) is code, not a project: neither a candidate nor
      // walked, unless it carries a manifest at its own level.
      if (entries.some((e) => e.name === ".git") && !entries.some((e) => e.isFile() && (MANIFEST_FILES as readonly string[]).includes(e.name))) continue;
      const project = await asProject(fs, abs, item.rel, item.depth, entries);
      if (project) {
        result.projects.push(project);
        continue;
      }
      if (item.depth < maxDepth) for (const n of childDirs(entries)) next.push({ rel: `${item.rel}/${n}`, depth: item.depth + 1 });
    }
    queue = next;
  }
  return finish(result);
}

function finish(r: DiscoverResult): DiscoverResult {
  r.projects.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return r;
}

/**
 * Is the directory `abs` (at `rel` below the root) a project, by the same rules as `discover` (manifest or legacy
 * heuristic)? Used before creating something inside a folder (EP-005 R3: no nested projects). Throws when `abs`
 * cannot be read.
 */
export async function projectAt(abs: string, rel: string, fs: DiscoverFs = nodeDiscoverFs): Promise<DiscoveredProject | null> {
  const entries = await fs.readdir(abs);
  return asProject(fs, abs, rel, rel.split("/").length, entries);
}

async function asProject(fs: DiscoverFs, abs: string, rel: string, depth: number, entries: DirEntryLike[]): Promise<DiscoveredProject | null> {
  const files = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
  const dirs = new Set(entries.filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => e.name));
  const folderName = rel.split("/").pop()!;
  const manifestFile = MANIFEST_FILES.find((f) => files.has(f)) ?? null;
  // Legacy (no manifest) project, any of: (1) brief.md|guion.md + raw/|RAW/|edit/; (2) raw/|RAW/ + edit/ (no brief needed);
  // (3) edit/ holding a review/ dir (a Frameback review lives there). A lone raw/ or edit/ is never enough (code repos).
  let heuristic = HEURISTIC_FILES.some((f) => files.has(f)) && HEURISTIC_DIRS.some((d) => dirs.has(d));
  if (!manifestFile && !heuristic) {
    heuristic = dirs.has("edit") && HEURISTIC_RAW_DIRS.some((d) => dirs.has(d));
    if (!heuristic && dirs.has("edit")) {
      try {
        heuristic = (await fs.readdir(path.join(abs, "edit"))).some((e) => e.isDirectory() && !e.isSymbolicLink() && e.name === "review");
      } catch {
        /* unreadable edit/ → not a project by this rule */
      }
    }
  }
  if (!manifestFile && !heuristic) return null;

  let manifest: ProjectManifest | null = null;
  let manifestError: string | null = null;
  const mtimes: number[] = [];
  if (manifestFile) {
    const mabs = path.join(abs, manifestFile);
    try {
      const st = await fs.lstat(mabs);
      mtimes.push(st.mtimeMs);
      // BL-063: only a regular file (a FIFO would block the read forever; a symlink is not followed)
      if (st.isFile && !st.isFile()) manifestError = "manifest is not a regular file";
      else if (st.size > MAX_MANIFEST_BYTES) manifestError = `manifest is larger than ${MAX_MANIFEST_BYTES / 1024} KB (${Math.ceil(st.size / 1024)} KB)`;
      else {
        const parsed = parseManifest(await fs.readFile(mabs));
        if (parsed.ok) manifest = parsed.manifest;
        else manifestError = parsed.reason;
      }
    } catch (e) {
      manifestError = `manifest is not readable (${(e as NodeJS.ErrnoException).code ?? "error"})`;
    }
  }
  const layout = resolveLayout(manifest);
  for (const d of [layout.deliveries, layout.final]) {
    try {
      mtimes.push((await fs.lstat(path.join(abs, ...d.split("/")))).mtimeMs);
    } catch {
      /* absent */
    }
  }
  return {
    path: rel,
    name: manifest?.name ?? folderName,
    template: manifest ? "v1" : "none",
    manifestFile,
    manifest,
    manifestError,
    layout,
    depth,
    activityMs: mtimes.length ? Math.max(...mtimes) : null,
  };
}
