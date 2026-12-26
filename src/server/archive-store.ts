/**
 * EP-009 (BL-147): what Frameback remembers of an archive, in `.frameback/archive/`.
 *  - `state.json`: the copy under way (or stopped) and EVERY copy finished and checked: one of them may hold the only copy of
 *    the originals, so none is ever forgotten.
 *  - `<id>.ndjson`: the journal of a copy, one line per file copied and one when its copy was read back and is equal. It is
 *    what resuming, checking and freeing rely on.
 *
 * A project may come from someone else, and these files with it: whatever is read here is validated, and a path is only ever
 * a plain relative one. A state that does not validate is refused whole and never written over.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promises as fsp, constants as FS } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { ARCHIVE_PARTS, FRAMEBACK_DIR, childEnv } from "../core/index.js";
import { FinalError, lstatOrNull, plainDir, writeFileSynced } from "./finals.js";

export const ARCHIVE_STATE_DIR = `${FRAMEBACK_DIR}/archive`;

/** The journal and the manifest of a copy: about a million files. One that is not ours cannot take the memory of the server. */
export const MAX_LIST_BYTES = 384 * 1024 * 1024;

/** A relative path that cannot leave its folder. */
export const isRel = (f: unknown): f is string => typeof f === "string" && f.length > 0 && f.length < 4096 && !f.includes("\0") && !f.split("/").some((s) => s === "" || s === "." || s === "..");
const Segment = z.string().max(255).refine((s) => isRel(s) && !s.includes("/"));
const Id = z.string().regex(/^[0-9a-f]{32}$/);
const Part = z.enum(ARCHIVE_PARTS);
const Count = z.object({ done: z.number().nonnegative(), total: z.number().nonnegative() });
const Folder = z.string().max(4096).refine((f) => f === "" || isRel(f));

const JobSchema = z.object({
  id: Id,
  principal: z.string(),
  startedAt: z.string(),
  parts: z.array(Part),
  diskId: z.string(),
  disk: z.string(),
  /** the folder the owner chose, relative to the disk */
  folder: Folder,
  /** the unfinished copy, inside `folder`; written here before it is created */
  tmpName: Segment,
  /** its folder was created and carries our mark */
  ready: z.boolean(),
  /** set right before the copy takes its final name */
  finalName: Segment.nullable(),
  /** the disk needs portable names (exFAT, FAT) */
  simple: z.boolean(),
  phase: z.enum(["copying", "checking", "paused", "cancelling"]),
  pause: z.object({ code: z.string(), message: z.string() }).nullable(),
  files: Count,
  bytes: Count,
  /** the process that makes it: its number and when it started, since numbers are reused */
  runner: z.object({ pid: z.number().int().positive(), started: z.string().nullable(), at: z.number(), token: z.string() }),
}).refine((j) => j.tmpName.endsWith(suffixOf(j.id)));
export type Job = z.infer<typeof JobSchema>;

const ArchivedSchema = z.object({
  id: Id,
  at: z.string(),
  diskId: z.string(),
  disk: z.string(),
  folder: Folder,
  parts: z.array(Part),
  files: z.number(),
  bytes: z.number(),
  outsideLinks: z.number(),
  skipped: z.number(),
  fromDisk: z.boolean(),
  released: z.array(z.object({ at: z.string(), parts: z.array(Part), bytes: z.number() })),
});
export type Archived = z.infer<typeof ArchivedSchema>;

const StateSchema = z.object({ job: JobSchema.nullable(), copies: z.array(ArchivedSchema) });
/** `copies`: oldest first. */
export type StateFile = z.infer<typeof StateSchema>;

export const suffixOf = (id: string) => `.copying-${id.slice(0, 8)}`;
export const newId = () => randomBytes(16).toString("hex");

export async function readState(projectReal: string): Promise<StateFile> {
  const dir = await plainDir(projectReal, ARCHIVE_STATE_DIR, false);
  const file = dir && path.join(dir, "state.json");
  const st = file && (await lstatOrNull(file));
  if (!st) return { job: null, copies: [] };
  try {
    if (!st.isFile() || st.size > 64 * 1024 * 1024) throw new Error("not ours");
    return StateSchema.parse(JSON.parse(await fsp.readFile(file, "utf8")));
  } catch {
    throw new FinalError(409, "unreadable_state", `What Frameback wrote about the archive of this project cannot be read or was changed (${ARCHIVE_STATE_DIR}/state.json, in the project). Nothing is copied, freed nor deleted while it is like that. Copies already made are still on their disks, each with its frameback-archive.json.`);
  }
}

const queue = new Map<string, Promise<unknown>>();
/** One change at a time, on what is on disk. `change` may throw to write nothing. */
export function updateState(projectReal: string, change: (s: StateFile) => void): Promise<StateFile> {
  const run = (queue.get(projectReal) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    const dir = (await plainDir(projectReal, ARCHIVE_STATE_DIR, true))!;
    const s = await readState(projectReal);
    change(s);
    StateSchema.parse(s); // never written if it could not be read back
    await writeFileSynced(path.join(dir, "state.json"), JSON.stringify({ schemaVersion: 1, ...s }, null, 2) + "\n");
    return s;
  });
  queue.set(projectReal, run);
  return run;
}

/** When a process started, as the system says it; null when it cannot be known. */
/** In UTC: the same answer for every process, also after changing the time zone. */
export const startedOf = (pid: number): Promise<string | null> =>
  new Promise((resolve) => execFile("/usr/bin/env", ["LC_ALL=C", "TZ=UTC", "/bin/ps", "-o", "lstart=", "-p", String(pid)], { env: childEnv(), timeout: 5000 }, (e, out) => resolve(e ? null : out.trim() || null)));

// ------------------------------------------------------------------- journal ----

const CopiedSchema = z.object({
  src: z.string().refine(isRel),
  dst: z.string().refine(isRel),
  size: z.number().nonnegative(),
  mtimeMs: z.number(),
  ctimeMs: z.number(),
  ino: z.number(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  /** modification time of the copy, as its disk gave it back */
  dstMtimeMs: z.number(),
});
export interface Copied extends z.infer<typeof CopiedSchema> {
  /** read back and equal */
  checked: boolean;
  /** and that reading came from the disk, not from this computer's memory */
  fromDisk: boolean;
}

export class Journal {
  readonly entries = new Map<string, Copied>();
  /** lines that are not ours: nothing is deleted relying on this journal */
  tampered = false;
  private constructor(private readonly file: string) {}

  static async open(projectReal: string, id: string): Promise<Journal> {
    if (!Id.safeParse(id).success) throw new FinalError(409, "unreadable_state", "the record of this copy is not valid");
    const dir = (await plainDir(projectReal, ARCHIVE_STATE_DIR, true))!;
    const j = new Journal(path.join(dir, `${id}.ndjson`));
    const st = await lstatOrNull(j.file);
    if (st && !st.isFile()) throw new FinalError(409, "unreadable_state", "the record of this copy is not a regular file");
    if (st && st.size > MAX_LIST_BYTES) throw new FinalError(409, "unreadable_state", "the record of this copy is too big to be one of Frameback's");
    const text = st ? await fsp.readFile(j.file, "utf8") : "";
    const lines = text.split("\n");
    for (const line of lines) if (line) j.read(line);
    if (text && !text.endsWith("\n")) await fsp.appendFile(j.file, "\n");
    return j;
  }

  private read(line: string): void {
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return; // a line cut by a crash: that file is copied or checked again
    }
    if (typeof e.forget === "string") return void this.entries.delete(e.forget);
    if (typeof e.ok === "string") {
      const known = this.entries.get(e.ok);
      if (known) Object.assign(known, { checked: true, fromDisk: e.disk === true });
      return;
    }
    const c = CopiedSchema.safeParse(e);
    if (c.success) this.entries.set(c.data.src, { ...c.data, checked: false, fromDisk: false });
    else this.tampered = true;
  }

  private async append(line: object): Promise<void> {
    const fh = await fsp.open(this.file, FS.O_WRONLY | FS.O_APPEND | FS.O_CREAT | FS.O_NOFOLLOW, 0o644);
    try {
      await fh.writeFile(JSON.stringify(line) + "\n");
    } finally {
      await fh.close();
    }
  }

  async copied(e: z.infer<typeof CopiedSchema>): Promise<void> {
    await this.append(e);
    this.entries.set(e.src, { ...e, checked: false, fromDisk: false });
  }
  async checked(src: string, fromDisk: boolean): Promise<void> {
    await this.append({ ok: src, disk: fromDisk });
    Object.assign(this.entries.get(src)!, { checked: true, fromDisk });
  }
  async forget(src: string): Promise<void> {
    await this.append({ forget: src });
    this.entries.delete(src);
  }
  /** Only for a copy that was cancelled: its own file, in our folder. */
  async remove(): Promise<void> {
    await fsp.rm(this.file, { force: true });
  }
}

export const sameFile = (a: { size: number; mtimeMs: number; ctimeMs: number; ino: number }, b: { size: number; mtimeMs: number; ctimeMs: number; ino: number }) =>
  a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino;
