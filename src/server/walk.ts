/** EP-009: every entry of a folder, without following symlinks or entering other disks. */
import { promises as fsp, type Stats } from "node:fs";
import path from "node:path";

export interface Walked {
  /** relative, `/`-separated */
  rel: string;
  kind: "file" | "dir" | "link" | "other";
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  nlink: number;
}

/** A folder that went away while looking holds nothing; any other error is one. */
export const ifGone = (e: NodeJS.ErrnoException): never[] => {
  if (e.code === "ENOENT" || e.code === "ENOTDIR") return [];
  throw e;
};

export async function walk(root: string, skip: (rel: string) => boolean = () => false): Promise<Walked[]> {
  const dev = (await fsp.lstat(root)).dev;
  const out: Walked[] = [];
  const pending = [""];
  while (pending.length) {
    const dir = pending.pop()!;
    const names = (await fsp.readdir(path.join(root, dir)).catch((e: NodeJS.ErrnoException) => (dir ? ifGone(e) : Promise.reject(e)))).sort();
    for (let i = 0; i < names.length; i += 64)
      for (const w of await Promise.all(
        names.slice(i, i + 64).map(async (n): Promise<Walked | null> => {
          const rel = dir ? `${dir}/${n}` : n;
          if (skip(rel)) return null;
          const st: Stats | null = await fsp.lstat(path.join(root, rel)).catch((e: NodeJS.ErrnoException) => {
            if (e.code === "ENOENT") return null; // it went away while reading
            throw e;
          });
          if (!st) return null;
          const kind = st.isSymbolicLink() ? "link" : st.isDirectory() ? (st.dev === dev ? "dir" : "other") : st.isFile() ? "file" : "other";
          return { rel, kind, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino, nlink: st.nlink };
        }),
      )) {
        if (!w) continue;
        out.push(w);
        if (w.kind === "dir") pending.push(w.rel);
      }
  }
  return out;
}

/** Device and inode: what a path IS, whatever its text (case, accents, other links). */
export const idOf = (st: { dev: number; ino: number }) => `${st.dev}:${st.ino}`;

/** Where a symlink of `root` (a real path) leads: relative to `root`, or null when it leaves it. Broken links are read by their text. */
export async function linkTarget(root: string, rel: string): Promise<{ text: string; inside: string | null }> {
  const abs = path.join(root, rel);
  const text = await fsp.readlink(abs);
  const real = await fsp.realpath(abs).catch(() => path.resolve(path.dirname(abs), text));
  const to = path.relative(root, real);
  return { text, inside: to.startsWith("..") || path.isAbsolute(to) ? null : to.split(path.sep).join("/") };
}

/** Removes a folder that holds nothing at all. A Mac's `rmdir` also takes one that only holds `._…` files, and them with it: so it is looked at before. */
export async function rmdirIfEmpty(dir: string): Promise<boolean> {
  if ((await fsp.readdir(dir).catch(() => ["?"])).length) return false;
  // exFAT on a Mac lists an accented name in one form and only removes it in the other
  return fsp.rmdir(dir).catch(() => fsp.rmdir(dir.normalize("NFC"))).then(() => true, () => false);
}
