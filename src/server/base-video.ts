/**
 * BL-101 (rework 2): the stem of the video an asset request starts from — ALWAYS with its `_vNN`, or null.
 * PROTOCOL §10.9: when the video is final, `baseVideo` is the final's versioned stem (the `_final` suffix is only a
 * name, the version lives in the manifest pointer `finals.<piece>.video.from`). Never a stem without a version:
 * the agent would have to guess "latest", which is exactly what the server froze it to avoid.
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import { resolveLayout, pieceDirs, stripRatio, type ProjectManifest } from "../core/project.js";

const VERSIONED = /_v(\d{2,})$/;
const VIDEO_EXT = /\.(mp4|mov|webm|mkv)$/i;
const stemOf = (rel: string): string => path.posix.basename(rel).replace(/\.[A-Za-z0-9]+$/, "");

export async function resolveBaseVideo(projectReal: string, manifest: ProjectManifest | null | undefined, piece: string, file: string | null): Promise<string | null> {
  if (!file) return null;
  const stem = stemOf(file);
  // a delivered version: `<base>_vNN` where <base> is not itself a final name (`reel_final_v05` is not a version of anything)
  const own = VERSIONED.exec(stem);
  if (own && !stem.slice(0, own.index).endsWith("_final")) return stem;
  // BL-109: versions of a piece compare without the ratio (`…_reel_v03` and `…_reel_9x16_v04` are one series)
  const base = stripRatio(stem.replace(/_final$/, ""));
  // 1. the final's pointer: `finals.<piece>.video.from` names the delivered version that was approved; it must be
  //    exactly `<base>[_<ratio>]_vNN` of THIS piece (a tampered pointer to another piece or a ghost file is ignored)
  const ptr = (manifest?.finals?.[piece] as Record<string, { from?: unknown } | undefined> | undefined)?.video;
  if (typeof ptr?.from === "string") {
    const s = stemOf(ptr.from);
    const m = VERSIONED.exec(s);
    if (m && stripRatio(s.slice(0, m.index)) === base) return s;
  }
  // 2. missing or broken pointer: highest `<base>[_<ratio>]_vNN` video in the piece folder, the flat deliveries and their previous
  const layout = resolveLayout(manifest);
  const d = pieceDirs(layout, piece);
  const dirs = [d.deliveries, d.previous, layout.deliveries, `${layout.deliveries}/${layout.previous}`];
  let best: { n: number; stem: string } | null = null;
  for (const rel of dirs) {
    let names: string[];
    try { names = await fsp.readdir(path.join(projectReal, rel)); } catch { continue; }
    for (const n of names) {
      if (!VIDEO_EXT.test(n)) continue;
      const s = n.replace(/\.[A-Za-z0-9]+$/, "");
      const m = VERSIONED.exec(s);
      if (!m || stripRatio(s.slice(0, m.index)) !== base) continue;
      const num = Number(m[1]);
      if (!best || num > best.n) best = { n: num, stem: s };
    }
  }
  return best?.stem ?? null;
}
