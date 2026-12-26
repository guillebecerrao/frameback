/**
 * EP-009 (BL-147): what a project is made of, in the parts the owner chooses from, and the names of the copy.
 *
 * Every file belongs to exactly one part. What records the work (comments, history, `.frameback/`, `contexto/`, the manifest,
 * sidecars and subtitles of the versions) is `record` wherever it is, also inside `edit/`: it weighs little, it is copied by
 * default and it is never freed.
 */
import path from "node:path";
import { classify, type ArchivePart, type DiscoveredProject } from "../core/index.js";
import { FinalError } from "./finals.js";
import { readPlain } from "./hash-file.js";
import { MAX_LIST_BYTES, isRel } from "./archive-store.js";
import { walk, type Walked } from "./walk.js";

/** The manifest of the copy, at its top. */
export const COPY_MANIFEST = "frameback-archive.json";

/** What a disk may take for the same name: case, accents' form, letters with a two-letter capital. */
const fold = (s: string) => s.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");

export function partOf(rel: string, dp: Pick<DiscoveredProject, "layout" | "template" | "manifestFile">): ArchivePart {
  const l = dp.layout;
  const under = (dir: string) => fold(rel).startsWith(`${fold(dir)}/`); // `RAW/` is `raw/` on a Mac's disk
  const segs = rel.split("/");
  const review = segs.indexOf("review");
  if (segs[0] === ".frameback" || under(l.context) || rel === dp.manifestFile) return "record";
  if (review >= 0 && review < segs.length - 2) return "record"; // <dir>/review/<stem>/…, wherever it is
  if (under(l.final)) return "finals"; // before the others: the layout may put it inside one of them
  // the innermost folder says what it is
  const areas = ([[l.deliveries, "versions"], [l.raw, "originals"], [l.workshop, "workshop"]] as const).filter(([dir]) => under(dir)).sort((a, b) => b[0].length - a[0].length);
  const area = areas[0]?.[1];
  if (area === "versions") return classify(rel, { layout: l, template: dp.template }).asset?.sidecar || /\.(srt|vtt)$/i.test(rel) ? "record" : "versions";
  if (area) return area;
  if (segs.length === 1 && /\.(md|txt|json|pdf)$/i.test(rel)) return "record";
  return "other";
}

/** The state of this very function: not part of the project. */
const isOwnState = (rel: string) => /^\.frameback\/(archive|to-trash|\.lock)$/.test(rel);
/** FILES that are not copied: the Finder's, locks and half-written ones. They are named, and never leave the project. A folder is never left out by its name. */
const isLeftOut = (rel: string) => /(^|\/)(\.DS_Store|\.lock|\._[^/]*)$/.test(rel) || /(^|\/)\.[^/]+\.(part|tmp)$/.test(rel) || /\.part$/.test(rel) || /^\.frameback\/.+\.tmp$/.test(rel);

export interface SourceFile extends Walked {
  part: ArchivePart;
}
export interface ProjectContents {
  files: SourceFile[];
  links: { rel: string; part: ArchivePart }[];
  dirs: string[];
  /** left out: the Finder's, locks, half-written files, sockets, other disks */
  skipped: string[];
}

export async function readContents(projectReal: string, dp: DiscoveredProject): Promise<ProjectContents> {
  const out: ProjectContents = { files: [], links: [], dirs: [], skipped: [] };
  for (const w of await walk(projectReal, isOwnState)) {
    if (w.kind === "dir") out.dirs.push(w.rel);
    else if (w.kind === "link") out.links.push({ rel: w.rel, part: partOf(w.rel, dp) });
    else if (w.kind === "other" || isLeftOut(w.rel)) out.skipped.push(w.rel);
    else out.files.push({ ...w, part: partOf(w.rel, dp) });
  }
  return out;
}

// --------------------------------------------------------------------- names ----

/** What exFAT, FAT and Windows do not take in a name, and a dot or space at the end. */
// eslint-disable-next-line no-control-regex
const ILLEGAL = /[:*?"<>|\\\u0000-\u001f]/g;
/** In NFC: a Mac cannot delete from exFAT a name written in the other form. */
export const portable = (seg: string) => seg.normalize("NFC").replace(ILLEGAL, "_").replace(/[. ]+$/, (m) => "_".repeat(m.length)) || "_";

/**
 * Names of the copy, folder by folder. They are the original ones unless the disk cannot take them (`simple`) or two
 * names would be the same one on a disk that ignores case and accents' form (`Clip.mov` / `clip.mov`): the second gets `~2`.
 */
export class CopyNames {
  private readonly dirs = new Map<string, string>([["", ""]]);
  private readonly used = new Map<string, string>();

  constructor(private readonly simple: boolean) {
    this.used.set(fold(COPY_MANIFEST), "\0"); // our manifest keeps its name
  }

  /** A pair used before (resuming): it stays. */
  know(src: string, dst: string): void {
    const s = src.split("/"), d = dst.split("/");
    if (s.length !== d.length) return;
    for (let i = 1; i <= s.length; i++) {
      const from = s.slice(0, i).join("/"), to = d.slice(0, i).join("/");
      this.dirs.set(from, to);
      this.used.set(fold(to), from);
    }
  }

  /** Something else has the name given to `rel`: another one. */
  clash(rel: string): string {
    this.used.set(fold(this.of(rel)), "\0");
    this.dirs.delete(rel);
    return this.of(rel);
  }

  of(rel: string): string {
    const known = this.dirs.get(rel);
    if (known !== undefined) return known;
    const parent = this.of(rel.includes("/") ? path.posix.dirname(rel) : "");
    const seg = this.simple ? portable(path.posix.basename(rel)) : path.posix.basename(rel);
    const ext = path.posix.extname(seg);
    for (let n = 1; ; n++) {
      const name = n === 1 ? seg : `${seg.slice(0, seg.length - ext.length)}~${n}${ext}`;
      const to = parent ? `${parent}/${name}` : name;
      const owner = this.used.get(fold(to));
      if (owner !== undefined && owner !== rel) continue;
      this.used.set(fold(to), rel);
      this.dirs.set(rel, to);
      return to;
    }
  }
}

// ------------------------------------------------------- the manifest of the copy ----

export interface CopyManifest {
  id: string;
  state: string;
  archivedAt: string;
  /** by its path in the project */
  files: Map<string, { path: string; copiedAs?: string; size: number; sha256: string }>;
  links: Map<string, { target: string; inside: boolean }>;
  leftOut: string[];
  fromDisk: boolean;
}

/** null: there is none. Throws when it is there and cannot be understood. */
export async function readManifest(copy: string): Promise<CopyManifest | null> {
  const bad = new FinalError(409, "unreadable_manifest", `The list of the copy (${COPY_MANIFEST}) cannot be read or was changed, so Frameback cannot tell what is in it. Archive the project again.`);
  let text: string;
  try {
    text = await readPlain(path.join(copy, COPY_MANIFEST), MAX_LIST_BYTES);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw bad;
  }
  try {
    const m = JSON.parse(text) as { id: string; state: string; archivedAt?: string; readFromDisk?: boolean; files?: { path: string; copiedAs?: string; size: number; sha256: string }[]; links?: { path: string; target: string; inside: boolean }[]; leftOut?: string[] };
    if (typeof m.id !== "string" || typeof m.state !== "string") throw bad;
    const files = m.files ?? [];
    const links = m.links ?? [];
    if (!files.every((f) => isRel(f.path) && (f.copiedAs === undefined || isRel(f.copiedAs))) || !links.every((l) => isRel(l.path) && typeof l.target === "string")) throw bad;
    return { id: m.id, state: m.state, archivedAt: m.archivedAt ?? "", files: new Map(files.map((f) => [f.path, f])), links: new Map(links.map((l) => [l.path, l])), leftOut: m.leftOut ?? [], fromDisk: m.readFromDisk === true };
  } catch {
    throw bad;
  }
}
