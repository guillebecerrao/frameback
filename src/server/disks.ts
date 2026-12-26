/**
 * EP-009 (BL-147): the disks of this Mac as a destination, and browsing them. The client only ever sees and sends a disk id
 * and a folder relative to it, never an absolute path; hidden folders are not shown nor accepted and no symlink is
 * followed. Capability `space.manage` (a reviewer never reaches this).
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as FS } from "node:fs";
import os from "node:os";
import path from "node:path";
import { childEnv, type ArchiveDisk, type ArchiveFolders } from "../core/index.js";
import { lane } from "./disk-lane.js";
import { FinalError, lstatOrNull as lstatOf } from "./finals.js";
import { checkFolderName } from "./folders.js";
import { isPermissionError } from "./trash.js";

const fsp = lane.fs;
const lstatOrNull = lane.wrap(lstatOf);

export interface DiskRoot {
  /** stays the same when the disk is connected again (the volume's UUID) */
  id: string;
  name: string;
  kind: ArchiveDisk["kind"];
  readOnly: boolean;
  /** why it is not used, whatever the folder; it is not even read */
  problem?: string;
  /** absolute, never sent to a client */
  path: string;
}
export interface Disks {
  /** null: this computer can do it; else why not */
  unavailable(): string | null;
  list(): Promise<DiskRoot[]>;
}

export const DISK_PERMISSION_HELP =
  "macOS does not let Frameback use this disk. On the Mac, open System Settings › Privacy & Security › Files and Folders (or Full Disk Access), allow it for the program that runs Frameback (your terminal, or “node” when it runs in the background), restart Frameback and try again.";

const VOLUMES = "/Volumes/";
const MAX_FOLDERS = 500;

/**
 * A command of the system, with a time limit: "" when it fails or does not answer. Whatever may touch a disk that went away goes
 * through here: a network disk that is down never answers, and asking from this process would leave it waiting for ever.
 */
export type Ask = (cmd: string, args: string[], ms: number) => Promise<string>;
export const ask: Ask = (cmd, args, ms) =>
  new Promise((resolve) => {
    const p = execFile(cmd, args, { env: childEnv(), maxBuffer: 8 * 1024 * 1024 }, (e, out) => {
      clearTimeout(t);
      resolve(e ? "" : out);
    });
    const t = setTimeout(() => {
      p.kill("SIGKILL");
      p.unref(); // it may be stuck inside the system and not even die: nobody waits for it
      resolve("");
    }, ms);
  });

const unescape = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** The disks, from the table of what is mounted (which touches none of them) and what each one answers. */
export const macDisks = (run: Ask): Disks => ({
  unavailable: () => (process.platform === "darwin" ? null : "Archiving on another disk is only available on a Mac."),
  async list() {
    const [table, tm] = await Promise.all([run("/sbin/mount", [], 5000), run("/usr/bin/tmutil", ["destinationinfo", "-X"], 5000)]);
    const timeMachine = new Set([...tm.matchAll(/<key>MountPoint<\/key>\s*<string>([^<]*)<\/string>/g)].map((m) => unescape(m[1])));
    const mounted = table.split("\n").map((l) => /^.* on (\/Volumes\/.+) \(([^()]*)\)$/.exec(l)).filter((m) => m !== null).map((m) => ({ mount: m[1], flags: m[2].split(", ") }))
      .filter((m) => !m.flags.includes("nobrowse") && !path.basename(m.mount).startsWith("."));
    const found = await Promise.all(mounted.map(async ({ mount, flags }): Promise<DiskRoot> => {
      const name = mount.slice(VOLUMES.length);
      const network = !flags.includes("local");
      const answers = (p: string) => run("/usr/bin/stat", ["-f", "%i", p], 4000).then((s) => s !== "");
      const [info, alive, backups] = await Promise.all([network ? "" : run("/usr/sbin/diskutil", ["info", "-plist", mount], 15_000), answers(mount), answers(`${mount}/Backups.backupdb`)]);
      const flag = (k: string) => new RegExp(`<key>${k}</key>\\s*<(true|false)/>`).exec(info)?.[1];
      const text = (k: string) => new RegExp(`<key>${k}</key>\\s*<string>([^<]*)</string>`).exec(info)?.[1];
      const uuid = /^[0-9A-Fa-f-]{8,40}$/.exec(text("VolumeUUID") ?? "")?.[0];
      return {
        id: uuid ?? `name-${createHash("sha256").update(name).digest("hex").slice(0, 24)}`,
        name,
        kind: network ? "network" : text("BusProtocol") === "Disk Image" ? "image" : flag("Internal") === "true" ? "internal" : "external",
        readOnly: flags.includes("read-only") || flag("WritableVolume") === "false",
        path: mount,
        ...(!alive ? { problem: "This disk does not answer. Connect it again, or eject it" } : timeMachine.has(mount) || backups ? { problem: "This disk is for Time Machine's backups: choose another one" } : {}),
      };
    }));
    return [{ id: "home", name: "This Mac", kind: "internal", readOnly: false, path: os.homedir() }, ...found];
  },
});

/** The real ones: only the program itself (`src/cli`) asks for them. */
export const systemDisks: Disks = macDisks(ask);
/** What a server has when nobody gave it the disks: a test, or a script, never reads those of whoever runs it. */
export const noDisks: Disks = {
  unavailable: systemDisks.unavailable,
  list: () => Promise.reject(new Error("this server was started without `space.disks`")),
};

export async function freeBytes(dir: string): Promise<{ free: number; block: number }> {
  const s = await fsp.statfs(dir);
  return { free: Number(s.bavail) * Number(s.bsize), block: Number(s.bsize) };
}

export async function diskView(d: DiskRoot): Promise<ArchiveDisk> {
  if (d.problem) return { id: d.id, name: d.name, kind: d.kind, free: null, problem: d.problem };
  const free = await freeBytes(d.path).then((s) => s.free, () => null);
  let problem = d.readOnly ? "This disk is read-only" : null;
  if (!problem) problem = await fsp.readdir(d.path).then(() => null, (e: unknown) => (isPermissionError(e) ? DISK_PERMISSION_HELP : "This disk cannot be read"));
  return { id: d.id, name: d.name, kind: d.kind, free, problem };
}

export async function findDisk(disks: Disks, id: string): Promise<DiskRoot | null> {
  const d = (await disks.list()).find((d) => d.id === id) ?? null;
  if (d?.problem) throw new FinalError(409, "disk_gone", `“${d.name}” cannot be used now. ${d.problem}.`);
  return d;
}

/** `folder` of a connected disk as an absolute path: plain folders on that disk, no symlink, nothing hidden. */
export async function openFolder(d: DiskRoot, folder: string): Promise<{ abs: string; segments: string[] }> {
  const bad = (m: string) => new FinalError(400, "invalid_path", m);
  if (folder.length > 2048 || folder.includes("\0") || folder.startsWith("/")) throw bad("invalid folder");
  const segments = folder === "" ? [] : folder.split("/");
  if (segments.some((s) => s === "" || s.startsWith("."))) throw bad("hidden folders are not allowed");
  let abs = await fsp.realpath(d.path);
  const { dev } = await fsp.lstat(abs);
  for (const s of segments) {
    abs = path.join(abs, s);
    const st = await lstatOrNull(abs);
    if (!st) throw new FinalError(404, "not_found", `the folder “${s}” is not there any more`);
    if (!st.isDirectory()) throw bad(`“${s}” is not a folder`);
    if (st.dev !== dev) throw bad(`“${s}” is another disk: choose that disk instead`);
  }
  return { abs, segments };
}

/** Why the copy cannot go into this folder. Compared by identity (device + inode), not by the text of the path. */
export async function destinationProblem(abs: string, projectsRoot: string, d: DiskRoot): Promise<string | null> {
  if (d.readOnly) return "This disk is read-only";
  const root = await fsp.stat(projectsRoot);
  for (let dir = abs; ; dir = path.dirname(dir)) {
    const st = await fsp.stat(dir);
    if (st.dev === root.dev && st.ino === root.ino) return "This folder is inside your projects: choose a place outside them";
    if (dir === path.dirname(dir)) break;
  }
  return fsp.access(abs, FS.W_OK).then(() => null, () => "Frameback cannot write in this folder");
}

export async function listFolders(d: DiskRoot, folder: string, projectsRoot: string, projectReal: string): Promise<ArchiveFolders> {
  const disk = await diskView(d);
  if (disk.problem) return { disk, folder: "", folders: [], truncated: false, problem: disk.problem, notice: null };
  const { abs, segments } = await openFolder(d, folder);
  const names = (await fsp.readdir(abs, { withFileTypes: true }).catch((e: unknown) => {
    throw isPermissionError(e) ? new FinalError(403, "no_permission", DISK_PERMISSION_HELP) : e;
  })).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name).sort((a, b) => a.localeCompare(b));
  const same = (await fsp.stat(abs)).dev === (await fsp.stat(projectReal)).dev;
  return {
    disk, folder: segments.join("/"), folders: names.slice(0, MAX_FOLDERS), truncated: names.length > MAX_FOLDERS,
    problem: await destinationProblem(abs, projectsRoot, d),
    notice: same ? "This is the same disk the project is on: the copy would not protect it if the disk fails, nor leave more free space."
      : d.kind === "image" ? "This is a disk image: a file kept on some other disk. The copy is only as safe as that file."
      : d.kind === "network" ? "This is a network disk: the copy may be slow, and it stops if the connection drops." : null,
  };
}

export async function createFolder(d: DiskRoot, folder: string, rawName: string, projectsRoot: string): Promise<string> {
  const name = checkFolderName(rawName);
  if (!name.ok) throw new FinalError(400, "bad_name", name.reason);
  const { abs, segments } = await openFolder(d, folder);
  const problem = await destinationProblem(abs, projectsRoot, d);
  if (problem) throw new FinalError(409, "bad_destination", problem);
  await fsp.mkdir(path.join(abs, name.name)).catch((e: NodeJS.ErrnoException) => {
    throw e.code === "EEXIST" ? new FinalError(409, "conflict", `“${name.name}” already exists here`) : e;
  });
  return [...segments, name.name].join("/");
}
