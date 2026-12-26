/** Small JSON files Frameback owns in a project's `.frameback/` folder: one safe, atomic way to write them. */
import { promises as fsp } from "node:fs";
import path from "node:path";
import { FRAMEBACK_DIR } from "../core/index.js";

/** Missing (it will be created) or a real folder; never a symlink or a file. */
export async function framebackDirIsPlain(projectReal: string): Promise<boolean> {
  const st = await fsp.lstat(path.join(projectReal, FRAMEBACK_DIR)).catch(() => null);
  return !st || (st.isDirectory() && !st.isSymbolicLink());
}

let counter = 0;
/** Atomic write (temp file + rename). The caller checks `framebackDirIsPlain` first and serializes its own writes. */
export async function writeFramebackJson(projectReal: string, name: string, data: unknown): Promise<void> {
  const dir = path.join(projectReal, FRAMEBACK_DIR);
  await fsp.mkdir(dir).catch((e: NodeJS.ErrnoException) => (e.code === "EEXIST" ? undefined : Promise.reject(e)));
  const tmp = path.join(dir, `${name}.${process.pid}.${Date.now()}.${++counter}.tmp`);
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), { flag: "wx" });
  await fsp.rename(tmp, path.join(dir, name));
}
