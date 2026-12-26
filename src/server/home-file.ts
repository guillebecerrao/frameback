/**
 * Private files of the user under `$FRAMEBACK_HOME` (paired devices, publishing connections): written 0600 in a 0700
 * folder, replaced atomically, one writer at a time across processes (a lock file created with O_EXCL).
 */
import { randomBytes } from "node:crypto";
import { constants as FS, promises as fs } from "node:fs";
import path from "node:path";
import { MANIFEST_FILES } from "../core/index.js";

/** Runs `fn` while holding `<file>.lock`. What a write that was cut left behind (it may hold a key) goes first. */
export async function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const lockFile = `${file}.lock`;
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      const h = await fs.open(lockFile, "wx", 0o600);
      await h.close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const st = await fs.stat(lockFile).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 10_000) {
        await fs.rm(lockFile, { force: true }); // left by a process that died mid-write
        continue;
      }
      if (Date.now() > deadline) throw new Error(`${lockFile} is held by another Frameback process; try again`);
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  try {
    await removeLeftovers(file);
    return await fn();
  } finally {
    await fs.rm(lockFile, { force: true });
  }
}

/** The `.tmp` of `writePrivateJson`: with the lock held, nobody is using one. */
async function removeLeftovers(file: string): Promise<void> {
  const prefix = `${path.basename(file)}.`;
  for (const name of await fs.readdir(path.dirname(file)))
    if (name.startsWith(prefix) && /^\d+\.[0-9a-f]{8}\.tmp$/.test(name.slice(prefix.length))) await fs.rm(path.join(path.dirname(file), name), { force: true });
}

const warned = new Set<string>();

/** Sets the mode of what is really at `target`, never of what a link leads to. */
async function setMode(target: string, mode: number): Promise<void> {
  const fh = await fs.open(target, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  try {
    await fh.chmod(mode);
  } finally {
    await fh.close();
  }
}

/**
 * If `file` exists, only its user may read it (0600) and its folder (0700): corrects what is more open, and says so. A symbolic
 * link leads to something that may not be Frameback's: it only warns.
 */
export async function tightenPrivate(file: string): Promise<void> {
  if (process.platform === "win32" || !(await fs.stat(file).catch(() => null))) return;
  for (const [target, mode, name] of [[path.dirname(file), 0o700, "the Frameback folder"], [file, 0o600, path.basename(file)]] as const) {
    const st = await fs.lstat(target);
    const link = st.isSymbolicLink();
    if (!link && !(st.mode & 0o077)) continue;
    const fixed = !link && (await setMode(target, mode).then(() => true, () => false));
    if (!fixed && warned.has(target)) continue;
    warned.add(target);
    const octal = `0${mode.toString(8)}`;
    process.stderr.write(`frameback: warning: ${link
      ? `${name} is a symbolic link, so its permissions are not checked: make sure that only you can open what it leads to (${octal})`
      : `other users of this computer could open ${name}; ${fixed ? `its permissions are now ${octal}` : `correct its permissions to ${octal}, Frameback could not`}`}\n`);
  }
}

/**
 * Refuses a FRAMEBACK_HOME inside the projects, where a project that is copied, synchronised or served would take the keys along.
 * A hidden folder directly in the root is fine (`~/.frameback` when the root is the home folder): nothing there is a project.
 */
export async function assertPrivateHome(home: string, root?: string): Promise<void> {
  const real = async (p: string): Promise<string> => fs.realpath(p).catch(async () => (path.dirname(p) === p ? p : path.join(await real(path.dirname(p)), path.basename(p))));
  const at = await real(path.resolve(home));
  let inside = false;
  if (root) {
    const rel = path.relative(await real(path.resolve(root)), at);
    inside = rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel) && !rel.startsWith("."));
  }
  for (let dir = at; !inside && path.dirname(dir) !== dir; dir = path.dirname(dir))
    for (const name of MANIFEST_FILES) inside ||= await fs.access(path.join(dir, name)).then(() => true, () => false);
  if (inside) throw new Error("FRAMEBACK_HOME is inside the projects: keys are not kept there. Use a folder outside them");
}

/** Replaces `file` atomically (tmp + rename), mode 0600. */
export async function writePrivateJson(file: string, data: unknown): Promise<void> {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    await fs.chmod(tmp, 0o600);
    await fs.rename(tmp, file);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}
