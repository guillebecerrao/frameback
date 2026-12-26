/**
 * Locate, read and resolve the script sidecar of a video (docs/PROTOCOL.md §8.1).
 * Order: explicit `--script <file>` -> `<video dir>/<stem>.script.json` -> none.
 * Never throws for a bad sidecar: it becomes a warning and "no script". Only these two paths are ever read.
 */
import { createHash } from "node:crypto";
import { promises as fs, type Stats } from "node:fs";
import path from "node:path";
import { SCRIPT_LIMITS, type Timeline } from "./schema.js";
import { parseScript, scriptStatus } from "./script.js";
import type { FrozenScript } from "./store.js";

export interface ResolveScriptOptions {
  /** explicit sidecar (CLI --script); used for re-freezing too */
  scriptPath?: string;
  /** `--no-script` */
  disabled?: boolean;
  /** frozen/resolved timeline: places sections that only have `beats` */
  timeline?: Timeline | null;
  videoDuration?: number | null;
  /** fingerprint hash of the video under review (sha1 of first + last 64 KB) */
  videoHash?: string | null;
}

export interface ResolvedScript {
  /** null when there is no script or it was ignored */
  frozen: FrozenScript | null;
  warnings: string[];
}

export async function resolveScript(videoPath: string, opts: ResolveScriptOptions = {}): Promise<ResolvedScript> {
  if (opts.disabled) return { frozen: null, warnings: [] };
  const video = path.resolve(videoPath);
  const dir = path.dirname(video);
  const stem = path.basename(video, path.extname(video));
  const explicit = Boolean(opts.scriptPath);
  const file = explicit ? path.resolve(opts.scriptPath!) : path.join(dir, `${stem}.script.json`);
  const name = path.basename(file);

  let st: Stats;
  try {
    st = await fs.lstat(file);
  } catch {
    return { frozen: null, warnings: explicit ? [`ignored --script ${name}: file not found`] : [] };
  }
  if (!explicit) {
    // auto-detected sidecar: a regular file, and (if a symlink) it must resolve inside the video's folder
    if (st.isSymbolicLink()) {
      const [real, realDir] = await Promise.all([fs.realpath(file).catch(() => null), fs.realpath(dir).catch(() => null)]);
      if (!real || !realDir || !real.startsWith(realDir + path.sep)) {
        return { frozen: null, warnings: [`ignored ${name}: it is a link that points outside the video's folder`] };
      }
      st = await fs.stat(file);
    }
  } else if (st.isSymbolicLink()) {
    st = await fs.stat(file).catch(() => st);
  }
  if (!st.isFile()) return { frozen: null, warnings: [`ignored ${explicit ? "--script " : ""}${name}: not a regular file`] };
  if (st.size > SCRIPT_LIMITS.maxBytes) {
    return { frozen: null, warnings: [`ignored ${name}: ${st.size} bytes is over the 2 MB limit; no script shown`] };
  }

  let bytes: Buffer;
  try {
    bytes = await fs.readFile(file);
  } catch (e) {
    // the error code only: Node's fs messages carry the absolute path (L3)
    return { frozen: null, warnings: [`ignored ${name}: ${(e as NodeJS.ErrnoException).code ?? "unreadable"}`] };
  }
  const parsed = parseScript(bytes, { timeline: opts.timeline ?? null, videoDuration: opts.videoDuration ?? null });
  if (!parsed.ok) {
    const shown = parsed.errors.slice(0, 3).join("; ");
    return { frozen: null, warnings: [`ignored invalid script ${name}: ${shown}${parsed.errors.length > 3 ? " …" : ""}`] };
  }
  const status = scriptStatus(parsed.script, { hash: opts.videoHash ?? null, duration: opts.videoDuration ?? null });
  const warnings = parsed.warnings.map((w) => `script: ${w}`);
  if (status === "stale") warnings.push(`script ${name} does not match this video (stale); it is shown with a warning`);
  return {
    frozen: { script: parsed.script, status, sourceFile: file, sourceMtime: st.mtime.toISOString(), sourceHash: createHash("sha1").update(bytes).digest("hex"), warnings: parsed.warnings },
    warnings,
  };
}
