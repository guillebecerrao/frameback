/**
 * The `<topic>_<situation>` base of a piece's files (PROTOCOL §9.3): every file of a piece starts with the same base as its
 * video. A file with another base (`otherproj_x_reel_cover-9x16_z_v03.png`) is not this piece's, even if its piece part
 * says `reel`. The base is the project folder's when a video of the piece uses it (or the piece has no video yet); else
 * the base of the piece's highest-version video (a project whose files predate the folder naming).
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import { classify, flatDirs, parseAssetName, parseProjectFolderName, pieceDirs, type DiscoveredProject } from "../core/index.js";

export const baseOf = (a: { topic: string; situation: string }) => `${a.topic}_${a.situation}`;

export async function pieceBaseOf(projectReal: string, dp: DiscoveredProject, piece: string): Promise<string | null> {
  const found: { base: string; v: number }[] = [];
  const dirs = [pieceDirs(dp.layout, piece).deliveries, flatDirs(dp.layout).deliveries, pieceDirs(dp.layout, piece).final, flatDirs(dp.layout).final];
  for (const dirRel of dirs) {
    let names: string[];
    try {
      names = await fsp.readdir(path.join(projectReal, ...dirRel.split("/")));
    } catch {
      continue;
    }
    for (const name of names) {
      const p = parseAssetName(name);
      if (!p.ok || p.asset.piece !== piece || p.asset.artifact !== "video" || p.asset.sidecar || p.asset.mediaKind !== "video") continue;
      if (classify(`${dirRel}/${name}`, { layout: dp.layout, template: dp.template }).class === "hidden") continue;
      found.push({ base: baseOf(p.asset), v: p.asset.version ?? Number.MAX_SAFE_INTEGER });
    }
  }
  const folder = parseProjectFolderName(path.posix.basename(dp.path ?? ""));
  const folderBase = folder.ok ? `${folder.topic}_${folder.situation}` : null;
  if (folderBase && (found.length === 0 || found.some((f) => f.base === folderBase))) return folderBase;
  if (found.length === 0) return null;
  return found.sort((a, b) => b.v - a.v)[0].base;
}
