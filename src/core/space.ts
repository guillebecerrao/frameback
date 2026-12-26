/**
 * EP-009: freeing space. Contract shared by the server and the UI (PROTOCOL §9.15).
 *
 * `.frameback/freed.json` is the list of delivered files Frameback moved to the Trash at the owner's request. A name
 * counts only while its file is missing: a file put back from the Trash is simply there again.
 */
import { promises as fsp, constants as FS } from "node:fs";
import path from "node:path";
import { FRAMEBACK_DIR, type ArtifactKey } from "./project.js";

export const FREED_FILE = "freed.json";
/** More than 100,000 long names; a file that is not ours cannot take the memory of the server. */
export const MAX_OWN_BYTES = 64 * 1024 * 1024;

export interface FreedFile {
  /** where it was, relative to the project */
  path: string;
  at: string;
  /** `cleanup`: versions of a finished piece; `archive`: the project was archived on another disk */
  by: "cleanup" | "archive";
}

/** What the UI shows on a review whose file was freed. */
export type FreedInfo = Pick<FreedFile, "at" | "by">;

/** By file name (names are unique by convention). Missing or unreadable = none. Never follows a symlink. */
/** Where files wait on their way to the Trash, inside `.frameback/`: `<name>/`, and the note `<name>.json` (PROTOCOL §9.15). */
export const TO_TRASH_DIR = "to-trash";

/** A regular file of ours, as JSON. Never through a symlink, and never waiting on a FIFO that has its name. */
export async function readOwn(file: string): Promise<unknown> {
  const fh = await fsp.open(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_OWN_BYTES) throw new Error("not a regular file");
    return JSON.parse(await fh.readFile("utf8"));
  } finally {
    await fh.close();
  }
}

const isBy = (by: unknown): by is FreedFile["by"] => by === "cleanup" || by === "archive";

/** What `freed.json` itself says. */
export async function readFreedFile(projectDir: string): Promise<Map<string, FreedFile>> {
  const out = new Map<string, FreedFile>();
  if (!(await fsp.lstat(path.join(projectDir, FRAMEBACK_DIR)).catch(() => null))?.isDirectory()) return out;
  const raw = (await readOwn(path.join(projectDir, FRAMEBACK_DIR, FREED_FILE)).catch(() => null)) as { files?: Record<string, FreedFile> } | null;
  for (const [name, f] of Object.entries(raw?.files ?? {})) if (typeof f?.path === "string" && typeof f.at === "string" && isBy(f.by)) out.set(name, { path: f.path, at: f.at, by: f.by });
  return out;
}

/** `freed.json`, and what is in the Trash but not there yet (a crash, or it cannot be written): the notes say it. */
export async function readFreed(projectDir: string): Promise<Map<string, FreedFile>> {
  const out = await readFreedFile(projectDir);
  if (!(await fsp.lstat(path.join(projectDir, FRAMEBACK_DIR)).catch(() => null))?.isDirectory()) return out;
  const waiting = path.join(projectDir, FRAMEBACK_DIR, TO_TRASH_DIR);
  if (!(await fsp.lstat(waiting).catch(() => null))?.isDirectory()) return out;
  for (const name of await fsp.readdir(waiting).catch(() => [] as string[])) {
    if (!name.endsWith(".json") || (await fsp.lstat(path.join(waiting, name.slice(0, -5))).catch(() => null))) continue;
    const n = (await readOwn(path.join(waiting, name)).catch(() => null)) as { at?: unknown; by?: unknown; named?: unknown } | null;
    if (typeof n?.at !== "string" || !isBy(n.by) || !Array.isArray(n.named)) continue;
    for (const f of n.named) if (typeof f === "string") out.set(path.posix.basename(f), { path: f, at: n.at, by: n.by });
  }
  return out;
}

/** Why something cannot be freed or archived now. `message` says the cause and the way out. */
export interface SpaceBlocker {
  code: "review_sent" | "agent_listening" | "agent_request" | "final_reopened" | "publishing" | "uploading" | "archiving";
  message: string;
}

// ---------------------------------------------------- versions of a piece (BL-146) --

export interface CleanupFile {
  /** relative to the project */
  file: string;
  artifact: ArtifactKey;
  version: number;
  size: number;
}

/** GET /api/project/cleanup?path=&piece= */
export interface CleanupPlan {
  piece: string;
  /** null: it can be done; else why this computer cannot (no Trash) */
  unavailable: string | null;
  blockers: SpaceBlocker[];
  /** artifacts with an approved final; empty = nothing to offer */
  finals: ArtifactKey[];
  remove: CleanupFile[];
  bytes: number;
  /** versions that stay, and why */
  keep: { file: string; why: string }[];
  /** artifacts with versions but no approved final: every version stays */
  noFinal: ArtifactKey[];
  /** sent back with the confirmation: what the owner saw is what is removed */
  planHash: string;
}

/** POST /api/project/cleanup {path, piece, planHash, confirm: true} */
export interface CleanupResult {
  piece: string;
  removed: string[];
  bytes: number;
  /** name of the folder in the Trash */
  trashName: string;
  /** false: the files are in the Trash, but it could not be written down yet (Frameback tries again) */
  recorded: boolean;
}

// --------------------------------------------------- archive a project (BL-147) --

export interface ArchiveDisk {
  id: string;
  name: string;
  kind: "internal" | "external" | "network" | "image";
  /** bytes; null when it could not be read */
  free: number | null;
  /** why nothing can be copied there (read-only, macOS denied it); null = usable */
  problem: string | null;
}

/** GET /api/archive/folders?path=&disk=&folder= */
export interface ArchiveFolders {
  disk: ArchiveDisk;
  /** relative to the disk ("" = its top), `/`-separated */
  folder: string;
  folders: string[];
  truncated: boolean;
  /** why the project cannot be copied into THIS folder; null = it can */
  problem: string | null;
  /** it can, but the owner should know (same disk as the project) */
  notice: string | null;
}

export const ARCHIVE_PARTS = ["originals", "finals", "record", "workshop", "versions", "other"] as const;
export type ArchivePart = (typeof ARCHIVE_PARTS)[number];

export interface ArchivePartView {
  part: ArchivePart;
  files: number;
  bytes: number;
  /** its folders and files at the top of the project, to recognise it */
  names: string[];
}

export type ArchivePhase = "copying" | "checking" | "paused" | "cancelling";
export interface ArchiveJobView {
  id: string;
  phase: ArchivePhase;
  /** why it stopped, and what to do */
  pause: { code: string; message: string } | null;
  startedAt: string;
  disk: string;
  folder: string;
  parts: ArchivePart[];
  files: { done: number; total: number };
  bytes: { done: number; total: number };
}

export interface ArchivedInfo {
  id: string;
  /** when the copy was checked */
  at: string;
  disk: string;
  /** the folder of the copy, relative to the disk */
  folder: string;
  parts: ArchivePart[];
  files: number;
  bytes: number;
  /** symlinks that leave the project: noted, never followed */
  outsideLinks: number;
  /** files left out (the Finder's, temporary or half-uploaded) */
  skipped: number;
  /** every copy was read back from its disk; false = this computer may have answered from its memory */
  fromDisk: boolean;
  /** what was moved to the Trash afterwards */
  released: { at: string; parts: ArchivePart[]; bytes: number }[];
}

/** GET /api/project/archive?path= */
export interface ArchiveState {
  /** null: it can be done here; else why not */
  unavailable: string | null;
  job: ArchiveJobView | null;
  /** the last copy */
  archived: ArchivedInfo | null;
  /** the copies before it, newest first: one of them may hold the only copy of what was freed */
  earlier: ArchivedInfo[];
  /** files that wait in the project on their way to, or back from, the Trash, and what Frameback could not write down */
  waiting: string[];
  /** what Frameback wrote about the copies cannot be read: nothing is done until it can */
  problem: string | null;
}

/** GET /api/project/archive/copies?path= : where each copy is now, by its id. `unknown`: its disk could not be looked at. */
export type CopyPlace = "there" | "missing" | "disconnected" | "unknown";
export interface ArchiveCopies {
  copies: Record<string, CopyPlace>;
}

/** GET /api/project/archive/parts?path= */
export interface ArchiveParts {
  parts: ArchivePartView[];
  blockers: SpaceBlocker[];
  outsideLinks: string[];
}

/** What can leave this computer once the copy is checked. */
export interface ReleasePart {
  part: "originals" | "workshop" | "versions";
  files: number;
  bytes: number;
  /** true: every file is in the copy, checked; false: NO other copy exists */
  copied: boolean;
  /** why it cannot go (changed since the copy); null = it can */
  problem: string | null;
  /** what stays of this part, and why; `list` holds the first ones */
  stays: { files: number; list: { file: string; why: string }[] };
}

/** GET /api/project/archive/release?path= */
export interface ReleasePlan {
  unavailable: string | null;
  blockers: SpaceBlocker[];
  /** why nothing can be freed now (the disk is not connected…); null = it can */
  problem: string | null;
  parts: ReleasePart[];
  /** links of the edit folder that lead into the originals: they stop working if the originals go */
  linksToOriginals: number;
  planHash: string;
}

/** POST /api/project/archive/release {path, parts, planHash, confirm: true, noOtherCopy?: true} */
export interface ReleaseResult {
  parts: ArchivePart[];
  bytes: number;
  trashName: string;
  /** as in CleanupResult */
  recorded: boolean;
}
