/**
 * EP-009 (BL-147): free the space of an archived project. Another step, with its own OK, only with a finished copy.
 *
 * - Only three things can go: the originals, the edit folder and the versions BL-146 would free. Finals, comments, history, context,
 *   publishing records, sidecars, the version each final came from and whatever is not recognised stay on the Mac.
 * - What was copied goes file by file, and only what the manifest of the copy names: each file is the one that was copied, and
 *   its copy, read again FROM ITS DISK (hash-file.ts) at that moment, has the same SHA-256 and is looked at once more right before its
 *   original moves. One new or changed file holds its whole part back.
 * - What is not named (the Finder's files, half-written ones, links made later), and what a delivered file links to, stays and
 *   is told, with the reason. Only folders left empty go away.
 * - What was NOT copied is told apart (`copied: false`) and needs a second yes (`noOtherCopy`). It is held back when something that stays
 *   links into it, or when a piece has no approved final yet.
 * - Everything is looked at again under the project lock, and once more after gathering it. Then, the Trash (trash.ts).
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { listShowcaseDirs, type ArchivePart, type DiscoveredProject, type ReleasePart, type ReleasePlan, type ReleaseResult } from "../core/index.js";
import { partOf, readContents, readManifest, type CopyManifest } from "./archive-plan.js";
import { Journal, readState, type Archived, type Copied } from "./archive-store.js";
import { keepAwake, type ArchiveManager } from "./archive.js";
import { blockersOf } from "./busy.js";
import { assertFree, linkedFiles, pieceVersions, trashNameOf, type CleanupDeps, type FinalPair, type Removable } from "./cleanup.js";
import { findDisk, openFolder } from "./disks.js";
import { lane } from "./disk-lane.js";
import * as finals from "./finals.js";
import { FinalError, withFreshManifest, withProjectLock } from "./finals.js";
import { hashFile } from "./hash-file.js";
import { discard, removeEmptied, stage, withHeldLock } from "./trash.js";
import { idOf, linkTarget, walk } from "./walk.js";

// everything on disks, one at a time (disk-lane.ts)
const fsp = lane.fs;
const lstatOrNull = lane.wrap(finals.lstatOrNull);
const plainDir = lane.wrap(finals.plainDir);

type Part = ReleasePart["part"];
type Entry = { rel: string; size: number; mtimeMs: number; ctimeMs?: number; ino: number };
interface Found {
  archived: Archived;
  /** the copy, absolute */
  copy: string;
  journal: Journal;
  parts: (ReleasePart & { entries: Entry[] })[];
  linksToOriginals: number;
  /** every approved final with the version it came from */
  pairs: FinalPair[];
  hash: string;
}

/** The finished copy, where the manifest says it is and with the same mark. */
async function copyOf(manager: ArchiveManager, projectReal: string, a: Archived): Promise<{ abs: string; manifest: CopyManifest }> {
  const disk = await findDisk(manager.disks, a.diskId);
  if (!disk) throw new FinalError(409, "disk_gone", `“${a.disk}” is not connected. Connect it: Frameback checks the copy again before freeing anything.`);
  const missing = new FinalError(409, "copy_missing", `The copy is not in “${a.folder}” on “${a.disk}” any more. Nothing can be freed without it.`);
  const { abs } = await openFolder(disk, a.folder).catch((e: unknown) => Promise.reject(e instanceof FinalError ? missing : e));
  const manifest = await readManifest(abs);
  if (manifest?.id !== a.id || manifest.state !== "checked") throw missing;
  // a copy inside the project is not one
  const project = idOf(await fsp.lstat(projectReal));
  for (let d = abs; ; d = path.dirname(d)) {
    if (idOf(await fsp.lstat(d)) === project) throw new FinalError(409, "bad_copy", "the copy is inside the project itself: nothing can be freed with it");
    if (d === path.dirname(d)) return { abs, manifest };
  }
}

/**
 * What a symlink goes through until what it leads to, piece by piece: the other links on the way and the last file or folder.
 * Empty when it leads to nothing. Throws when that cannot be told.
 */
async function wayOf(start: string): Promise<string[]> {
  const out: string[] = [];
  let at = path.parse(start).root;
  let todo = start.split(path.sep).filter(Boolean);
  for (let hops = 0; todo.length; ) {
    const seg = todo.shift()!;
    if (seg === ".") continue;
    if (seg === "..") {
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, seg);
    const st = await fsp.lstat(next).catch((e: NodeJS.ErrnoException) => (e.code === "ENOENT" || e.code === "ENOTDIR" ? null : Promise.reject(e)));
    if (!st) return [];
    if (!st.isSymbolicLink()) {
      at = next;
      continue;
    }
    if (++hops > 40) return [];
    out.push(next);
    const text = await fsp.readlink(next);
    if (path.isAbsolute(text)) at = path.parse(text).root;
    todo = [...text.split(path.sep).filter(Boolean), ...todo];
  }
  return [...out, at];
}

/** `seen`: files already compared by their bytes, so that looking again under the lock does not read gigabytes. */
async function look(manager: ArchiveManager, projectReal: string, dp0: DiscoveredProject, seen = new Map<string, boolean>()): Promise<Found> {
  const { copies, job } = await readState(projectReal);
  const archived = copies.at(-1);
  if (!archived) throw new FinalError(409, "not_archived", "archive the project first: nothing can be freed without a checked copy");
  if (job) throw new FinalError(409, "busy", "a copy of this project is under way or stopped: finish it or cancel it first");
  if (dp0.template !== "v1" || dp0.manifestError) throw new FinalError(409, "template_required", "Frameback frees space only in projects with the folder template and a valid proyecto.json");
  const { abs: copy, manifest } = await copyOf(manager, projectReal, archived);
  const dp = await withFreshManifest(projectReal, dp0);
  const journal = await Journal.open(projectReal, archived.id);
  const contents = await readContents(projectReal, dp);
  const links = new Map<string, Entry>();
  for (const w of await walk(projectReal, (rel) => rel === ".frameback")) if (w.kind === "link") links.set(w.rel, w);

  // the versions that could go, by the rules of BL-146, piece by piece
  const linked = await linkedFiles(projectReal);
  const versions: Removable[] = [];
  const kept: { file: string; why: string }[] = [];
  const pairs: FinalPair[] = [];
  const unfinished: string[] = [];
  const pieces = new Set((await listShowcaseDirs(projectReal, dp.layout)).map((d) => d.piece).filter((p): p is string => !!p));
  for (const p of [...(dp.manifest?.pieces ?? []).map((x) => x.id), ...Object.keys(dp.manifest?.finals ?? {})]) pieces.add(p);
  for (const p of pieces) {
    const v = await pieceVersions(projectReal, dp, p, linked);
    for (const x of v.remove) versions.push(x); // not `push(...)`: there is a limit to the arguments
    for (const x of v.keep) kept.push(x);
    pairs.push(...v.pairs);
    if (!v.finals.includes("video")) unfinished.push(p);
  }

  // every identity from a path up to the top of its disk: a link to a folder reaches what is in it
  const ids = new Map<string, Set<string>>();
  const above = async (abs: string): Promise<Set<string>> => {
    const known = ids.get(abs);
    if (known) return known;
    const all = new Set([idOf(await fsp.lstat(abs)), ...(abs === path.dirname(abs) ? [] : await above(path.dirname(abs)))]);
    ids.set(abs, all);
    return all;
  };
  const inProject = (rel: string) => path.join(projectReal, ...rel.split("/"));

  // what stays needs these: identity -> the link of a delivery, a final or the record that leads there, or the project itself
  const needed = new Map<string, string>();
  const use = async (link: string) => {
    for (const step of await wayOf(inProject(link)).catch(() => [])) { // what cannot be followed is in `linked.unreadable`
      const id = idOf(await fsp.lstat(step));
      if (!needed.has(id)) needed.set(id, `${link} needs it`);
    }
  };
  for (const l of contents.links) if (l.part !== "originals" && l.part !== "workshop") await use(l.rel);
  // a link nobody wrote down stays, and so does what it leads to
  const isNamedLink = async (rel: string) => {
    const was = manifest.links.get(rel);
    if (!was) return false;
    const now = await linkTarget(projectReal, rel);
    return was.inside === (now.inside !== null) && was.target === (now.inside ?? now.text);
  };
  const loose = new Set<string>();
  for (const l of contents.links) if (archived.parts.includes(l.part) && !(await isNamedLink(l.rel))) {
    loose.add(l.rel);
    if (l.part === "originals" || l.part === "workshop") await use(l.rel);
  }
  for (const pointers of Object.values(dp.manifest?.finals ?? {})) for (const p of Object.values(pointers ?? {}) as { file?: unknown; from?: unknown }[])
    for (const f of [p?.file, p?.from]) if (typeof f === "string") {
      const st = await lstatOrNull(path.resolve(projectReal, f)).catch(() => null);
      if (st) needed.set(idOf(st), "it is an approved final, or the version it came from");
    }
  const neededBy = async (rel: string) => {
    if (!needed.size) return null;
    const own = needed.get(idOf(await fsp.lstat(inProject(rel))));
    if (own) return own;
    for (const id of await above(path.dirname(inProject(rel)))) if (needed.has(id)) return needed.get(id)!;
    return null;
  };

  const of = (part: ArchivePart): Entry[] => [...contents.files.filter((f) => f.part === part), ...contents.links.filter((l) => l.part === part).map((l) => links.get(l.rel)!)].filter(Boolean);
  const parts: Found["parts"] = [];
  for (const part of ["originals", "versions", "workshop"] as const satisfies readonly Part[]) {
    const all: Entry[] = part === "versions" ? versions.map((v) => ({ ...v, rel: v.file })) : of(part);
    const stays = [
      ...(part === "versions" ? kept : []),
      ...contents.skipped.filter((f) => partOf(f, dp) === part).map((file) => ({ file, why: "it was left out of the copy (a system or half-written file)" })),
    ];
    const copied = archived.parts.includes(part);
    const entries: Entry[] = [];
    const uses: string[] = [];
    for (const e of all) {
      const by = await neededBy(e.rel);
      if (by) uses.push(e.rel);
      if (loose.has(e.rel)) stays.push({ file: e.rel, why: "this link is not in the list of the copy" });
      else if (by && (copied || part === "originals")) stays.push({ file: e.rel, why: by });
      else entries.push(e);
    }
    if (!entries.length && !stays.length) continue;
    let problem: string | null = null;
    if (part === "originals" && !copied) problem = "The originals are not in the copy. Archive the project again with them first."; // irreplaceable: never without a copy
    else if (part !== "versions" && linked.unreadable) problem = `A link of the project cannot be read (${linked.unreadable}), so Frameback cannot tell what needs these files.`;
    else if (copied) {
      const changed: string[] = [];
      for (const e of entries) if (!links.has(e.rel) && !(await isTheCopied(projectReal, e, journal.entries.get(e.rel), manifest, seen))) changed.push(e.rel);
      if (changed.length) problem = `${changed.length} ${changed.length === 1 ? "file is" : "files are"} new or changed since the copy (${changed.slice(0, 3).join(", ")}${changed.length > 3 ? "…" : ""}). Archive the project again first.`;
    } else if (part === "workshop") {
      if (uses.length) {
        const by = [...new Set(await Promise.all(uses.map(neededBy)))].slice(0, 3).join(", ");
        problem = `Files that stay use this folder (${by}).`;
      } else if (!pieces.size || unfinished.length) problem = `${unfinished.join(", ") || "This project"} has no approved final yet, so the edit may still be needed.`;
    }
    if (!entries.length) problem ??= "There is nothing here that can go.";
    parts.push({ part, files: entries.length, bytes: entries.reduce((n, e) => n + (links.has(e.rel) ? 0 : e.size), 0), copied, problem, stays: { files: stays.length, list: stays.slice(0, STAYS_SHOWN) }, entries });
  }

  // the edit folder lives on links into the originals: they would stop working, and the owner is told how many
  const going = new Set<string>();
  const folders = new Set<string>();
  for (const e of parts.find((p) => p.part === "originals")?.entries ?? []) {
    going.add(idOf(await fsp.lstat(inProject(e.rel))));
    folders.add(path.posix.dirname(e.rel));
  }
  for (const d of folders) for (const id of await above(inProject(d))) going.add(id);
  let linksToOriginals = 0;
  for (const l of contents.links) if (l.part === "workshop" && going.size)
    for (const step of await wayOf(inProject(l.rel)).catch(() => [])) if (step !== inProject(l.rel) && going.has(idOf(await fsp.lstat(step)))) {
      linksToOriginals++;
      break;
    }
  const hash = createHash("sha256").update(JSON.stringify([archived.id, parts.map((p) => [p.part, p.copied, p.entries.map(sig).sort()]), pairs])).digest("hex");
  return { archived, copy, journal, parts, linksToOriginals, pairs, hash };
}

const STAYS_SHOWN = 50;
const sig = (e: Entry) => `${e.rel}\0${e.size}\0${e.mtimeMs}\0${e.ino}`;

/** The file is the one that was copied, and the manifest of the copy names it. Only its `ctime` moved (a Finder tag, an application that opened it): its bytes are read. */
async function isTheCopied(projectReal: string, e: Entry, c: Copied | undefined, manifest: CopyManifest, seen: Map<string, boolean>): Promise<boolean> {
  if (!c?.checked || c.size !== e.size || c.mtimeMs !== e.mtimeMs || c.ino !== e.ino) return false;
  const named = manifest.files.get(e.rel);
  if (named?.sha256 !== c.sha256 || (named.copiedAs ?? named.path) !== c.dst) return false;
  const abs = path.join(projectReal, e.rel);
  const ctimeMs = e.ctimeMs ?? (await lstatOrNull(abs))?.ctimeMs;
  if (c.ctimeMs === ctimeMs) return true;
  const key = `${sig(e)}\0${ctimeMs}`;
  if (!seen.has(key)) seen.set(key, (await hashFile(abs).catch(() => "")) === c.sha256);
  return seen.get(key)!;
}

export async function releasePlan(manager: ArchiveManager, project: { abs: string; dp: DiscoveredProject }, deps: CleanupDeps): Promise<ReleasePlan> {
  const projectReal = await fsp.realpath(project.abs);
  const [unavailable, blockers] = await Promise.all([deps.trash.unavailable(), blockersOf(project.abs, project.dp, deps)]);
  try {
    const f = await look(manager, projectReal, project.dp);
    return { unavailable, blockers, problem: null, linksToOriginals: f.linksToOriginals, planHash: f.hash, parts: f.parts.map(({ entries: _own, ...p }) => p) };
  } catch (e) {
    if (!(e instanceof FinalError)) throw e;
    return { unavailable, blockers, problem: e.message, linksToOriginals: 0, planHash: "", parts: [] };
  }
}

const releasing = new Set<string>();
export const isReleasing = (projectReal: string) => releasing.has(projectReal);

export interface ReleaseInput {
  parts: Part[];
  planHash: string;
  noOtherCopy: boolean;
  principal: string;
}

export async function release(manager: ArchiveManager, project: { abs: string; dp: DiscoveredProject }, input: ReleaseInput, deps: CleanupDeps): Promise<ReleaseResult> {
  const projectReal = await fsp.realpath(project.abs);
  const { dp } = project;
  if (releasing.has(projectReal)) throw new FinalError(409, "busy", "this project is being freed already");
  await assertFree(project.abs, dp, deps);
  releasing.add(projectReal);
  const awake = keepAwake();
  try {
    const seen = new Map<string, boolean>();
    const pick = async () => {
      const f = await look(manager, projectReal, dp, seen);
      if (f.hash !== input.planHash) throw new FinalError(409, "plan_stale", "the files changed since you looked: nothing was moved. Look at the list again");
      const chosen = f.parts.filter((p) => input.parts.includes(p.part));
      if (!chosen.length || chosen.length !== input.parts.length) throw new FinalError(400, "invalid_request", "choose what to free from the list");
      const held = chosen.find((p) => p.problem);
      if (held) throw new FinalError(409, "held_back", held.problem!);
      if (chosen.some((p) => !p.copied) && !input.noOtherCopy) throw new FinalError(400, "no_other_copy", "part of what you chose is not in the copy: confirm that you know no other copy exists");
      return { ...f, chosen };
    };
    // the copies, read again now: minutes for a big project, so before the lock
    const first = await pick();
    const bad = async (rel: string) => {
      await copyOf(manager, projectReal, first.archived); // names the cause when the disk was pulled out
      return new FinalError(409, "bad_copy", `nothing was moved: the copy of ${rel} is missing or is not equal to the original any more. Archive the project again`);
    };
    /** the copy as it is now; null = not a regular file of the copy, or it is the original itself */
    const copyNow = async (rel: string, dst: string) => {
      const dir = path.posix.dirname(dst);
      if (dir !== "." && !(await plainDir(first.copy, dir, false).catch(() => null))) return null;
      const [st, own] = await Promise.all([lstatOrNull(path.join(first.copy, dst)).catch(() => null), lstatOrNull(path.join(projectReal, rel))]);
      return st?.isFile() && own && idOf(st) !== idOf(own) ? [st.dev, st.ino, st.size, st.mtimeMs, st.ctimeMs].join(":") : null;
    };
    const reread = new Map<string, { dst: string; was: string }>();
    const copies = first.chosen.filter((p) => p.copied).flatMap((p) => p.entries).flatMap((e) => first.journal.entries.get(e.rel) ?? []); // the links are in the manifest
    for (let i = 0; i < copies.length; i += 100) {
      const some = copies.slice(i, i + 100);
      const abs = (c: Copied) => path.join(first.copy, c.dst);
      for (const c of some) if (!(await copyNow(c.src, c.dst))) throw await bad(c.src);
      const uncached = await manager.uncache(some.map(abs));
      for (const c of some) {
        if (!uncached.has(abs(c))) throw new FinalError(409, "cannot_verify", `Nothing was moved: this computer could not take the copy of ${c.src} out of its memory, so Frameback cannot be sure of reading it from “${first.archived.disk}”. Eject the disk, connect it again and try once more.`);
        const was = await copyNow(c.src, c.dst);
        const equal = (await hashFile(abs(c)).catch(() => "")) === c.sha256;
        if (!was || !equal || (await copyNow(c.src, c.dst)) !== was) throw await bad(c.src);
        reread.set(c.src, { dst: c.dst, was });
        await manager.opts.onReread?.(c.src);
      }
    }
    // what has no other copy goes only because the finals are good: the bytes say it, not the manifest
    if (first.chosen.some((p) => !p.copied)) for (const p of first.pairs) {
      const [a, b] = await Promise.all([p.final, p.source].map((f) => hashFile(path.join(projectReal, ...f.split("/")))));
      if (a !== b) throw new FinalError(409, "final_differs", `nothing was moved: ${path.posix.basename(p.final)} is not equal to ${path.posix.basename(p.source)}, the version the project says it came from. Approve the final again first`);
    }
    const now = new Date();
    const at = now.toISOString();
    const { staged, released, emptied } = await withHeldLock(projectReal, async () => {
      await assertFree(project.abs, dp, { ...deps, archiving: (p) => manager.isRunning(p) });
      const f = await pick();
      const expected = new Set(f.chosen.flatMap((p) => p.entries.map(sig)));
      // every file that goes as "copied"; a link has its line in the manifest instead
      const needsCopy = new Set(f.chosen.filter((p) => p.copied).flatMap((p) => p.entries.filter((e) => f.journal.entries.has(e.rel)).map((e) => e.rel)));
      const released = { parts: f.chosen.map((p) => p.part), bytes: f.chosen.reduce((n, p) => n + p.bytes, 0) };
      // the versions, and any other file with a review: that review keeps opening and says why its file is not here
      const named: string[] = [];
      for (const p of f.chosen) for (const { rel } of p.entries)
        if (p.part === "versions" || (await lstatOrNull(path.join(projectReal, path.posix.dirname(rel), "review", path.posix.parse(rel).name)).catch(() => null))) named.push(rel);
      const log = { at, actor: "human", principal: input.principal, action: "archive-release", ...released, notCopied: f.chosen.filter((p) => !p.copied).map((p) => p.part) };
      const staged = await stage(projectReal, trashNameOf(dp, now), f.chosen.flatMap((p) => p.entries.map((e) => ({ rel: e.rel, ino: e.ino, size: e.size, mtimeMs: e.mtimeMs }))), { by: "archive", at, named, log, released: { copy: f.archived.id, ...released } }, {
        before: async (rel) => {
          if (!needsCopy.has(rel)) return;
          const r = reread.get(rel);
          if (!r || (await copyNow(rel, r.dst)) !== r.was) throw await bad(rel);
        },
        verify: async (dir) => {
          if (await copyOf(manager, projectReal, f.archived).then(() => false, () => true)) return false;
          const got = (await walk(dir)).filter((w) => w.kind !== "dir" && w.rel !== "frameback-restore.json");
          return got.length === expected.size && got.every((w) => expected.has(sig(w)));
        },
      });
      return { staged, released, emptied: f.chosen.flatMap((p) => p.entries.map((e) => e.rel)) };
    });
    const { recorded } = await discard(staged, deps.trash);
    await withProjectLock(projectReal, () => removeEmptied(projectReal, emptied, [dp.layout.raw, dp.layout.workshop])).catch(() => undefined);
    return { ...released, trashName: staged.name, recorded };
  } finally {
    awake();
    releasing.delete(projectReal);
  }
}
