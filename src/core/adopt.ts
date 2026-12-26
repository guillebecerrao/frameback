/**
 * Adopt the project template — PLAN only (EP-006 N10, SPEC §8.3). Applying/undoing is N11 (BL-053).
 *
 * `planAdopt(dir)` reads the disk (readdir/lstat/readFile only — it never writes) and returns a deterministic,
 * human-reviewable plan to move an in-progress project into the v1 template (PROTOCOL §9.2):
 *
 *  - Move-only: never renames, deletes or overwrites. Names are kept as they are (a legacy `reel_v2.mp4` lands in
 *    `entregas/reel/` unchanged and is reported as `legacy_name`).
 *  - `RAW/` → `raw/` file by file; loose `<base>_vN.<video>` in `edit/` or the project root → the highest N of each base
 *    to `entregas/<piece>/`, the rest to `entregas/<piece>/anteriores/` (BL-090: every piece has its own folder, also a
 *    single one); versioned covers/thumbs likewise. Every unit travels together: video + its sidecars
 *    (`<stem>.srt|vtt|ass|json|timeline.json|script.json`) + its `review/<stem>/` directory.
 *  - The piece: the one of a conventional name (`parseAssetName`); for a legacy name, the base when it is a piece id
 *    (`reel_v6` → `reel`) or its first `_` word (`reel_madre_v2` → `reel`). Two video bases that land on one piece are
 *    `ambiguous_piece`, a video base without a piece is `no_piece`: both held back (with sidecars and review). A cover
 *    without a piece goes to the only video piece of the plan, else it is held back too. Sub-folders of `entregas/`
 *    that are not piece folders (`entregas/muestras/`) are never touched.
 *  - A base whose units have ANY conflict is held back as a whole (never half-moved).
 *  - Anything ambiguous is `untouched` with a reason; symlinks, collisions, volume crossings, locked reviews and bad
 *    targets are `conflicts` with a stable `code`.
 *  - `review.json` path fields (`video.file`, `nextVideo`, `timeline.sourceFile`, `script.sourceFile`, relative to the
 *    review dir) that would dangle after the moves become `rewrite-review` ops (apply keeps a `.bak`).
 *  - A versioned file whose name looks final (`final` as a `_`/`-` separated word: `final_charla_v4.mp4`) is held back
 *    with a `final_candidate` warning until the human decides (BL-053 decision 3); `includeFinalNamed` plans it like
 *    any other version. Subfolders (`_reemplazados/`, `thumbnail/`…) are never moved, only reported.
 *  - `planHash` = sha256 over the plan and the lstat state (mtime, size) of every source, so it is stable for the same
 *    disk and changes when a source changes.
 *
 * Plan paths are relative to the project, `/`-separated. Reuses the N1 contracts of project.ts.
 */
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import type { AdoptOp, AdoptPlan } from "./api.js";
import {
  DEFAULT_LAYOUT,
  FRAMEBACK_DIR,
  MANIFEST_FILES,
  MANIFEST_KIND,
  PIECE_RE,
  ProjectManifest,
  classify,
  flatDirs,
  pieceDirs,
  resolveLayout,
  mediaKindOf,
  parseAssetName,
  parseManifest,
  parseProjectFolderName,
  safeResolve,
} from "./project.js";
import { REVIEW_DIR_NAME, REVIEW_FILE } from "./store.js";

export const ADOPT_PLAN_VERSION = 1;

export type AdoptConflictCode =
  | "symlink"
  | "collision"
  | "cross_volume"
  | "locked"
  | "bad_target"
  | "invalid_manifest"
  | "unreadable"
  | "special_file";

export type AdoptStatus = "ready" | "partial" | "already_adopted" | "blocked";

export interface AdoptOpX extends AdoptOp {
  /** unit this op belongs to: `video:reel`, `cover:cover_A`, `raw`, `project` */
  group: string;
  role: "mkdir" | "raw" | "asset" | "sidecar" | "review" | "manifest" | "rewrite";
  /** rewrite-review: `to` is the post-move review.json; `from` its pre-move path */
  edits?: { field: string; from: string; to: string }[];
  /** rewrite-review: copy kept before editing */
  backup?: string;
  /** write-manifest: the file content */
  content?: unknown;
}

export interface AdoptConflict {
  path: string;
  code: AdoptConflictCode;
  reason: string;
  to?: string;
}

export interface AdoptWarning {
  path: string;
  code: "legacy_name" | "no_piece" | "ambiguous_piece" | "flat_layout" | "final_by_hand" | "folder_name" | "review_unreadable" | "review_path_outside" | "final_candidate";
  message: string;
}

export interface AdoptPlanX extends AdoptPlan {
  version: typeof ADOPT_PLAN_VERSION;
  status: AdoptStatus;
  ops: AdoptOpX[];
  conflicts: AdoptConflict[];
  warnings: AdoptWarning[];
  summary: { mkdirs: number; moves: number; rewrites: number; manifest: boolean; groups: number; held: number; conflicts: number; untouched: number };
}

export interface AdoptOptions {
  /** force the case-insensitivity of the volume (tests); default: probed */
  caseInsensitive?: boolean;
  /** injectable lstat of entries (tests simulate another volume); default fs.lstat */
  lstat?: (abs: string) => Promise<import("node:fs").Stats>;
  /** plan versioned files whose name looks final like any other version (default: held back with a warning) */
  includeFinalNamed?: boolean;
}

/** `final` as a whole word of the stem (`final_v3`, `reel-final_v2`, `final_charla_v4`), case-insensitive. */
export function looksFinal(name: string): boolean {
  const stem = name.replace(/\.[^.]*$/, "");
  return stem.split(/[_\-. ]+/).some((w) => w.toLowerCase() === "final");
}

// -------------------------------------------------------------- helpers ----

type Kind = "file" | "dir" | "symlink" | "other";
interface Ent {
  name: string;
  kind: Kind;
  dev: number;
  mtimeMs: number;
  size: number;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const VIDEO_VERSIONED = /^(?<stem>(?<base>.+)_v(?<n>\d+))\.(?<ext>[A-Za-z0-9]+)$/;
const SIDE_EXT = new Set(["srt", "vtt", "ass", "json", "timeline.json", "script.json"]);
const REVIEW_FIELDS: string[][] = [["video", "file"], ["nextVideo"], ["timeline", "sourceFile"], ["script", "sourceFile"]];
const MAX_SCAN_DEPTH = 3;

function kindOf(st: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): Kind {
  return st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "other";
}

const join = (...p: string[]) => p.filter(Boolean).join("/");

interface Cand {
  rel: string;
  dir: string;
  name: string;
  stem: string;
  base: string;
  n: number;
  type: "video" | "cover";
  ent: Ent;
}

interface Item {
  from: string;
  to: string;
  role: "asset" | "sidecar" | "review";
  ent: Ent;
  /** review dirs: files inside, for the hash */
  inside?: { rel: string; mtimeMs: number; size: number }[];
  review?: { json: unknown } | { unreadable: string };
}

// ---------------------------------------------------------------- plan ----

export async function planAdopt(dirArg: string, opts: AdoptOptions = {}): Promise<AdoptPlanX> {
  let root: string;
  try {
    root = await fsp.realpath(path.resolve(dirArg));
  } catch {
    throw new Error(`not a directory: ${dirArg}`);
  }
  const rootSt = await fsp.lstat(root);
  if (!rootSt.isDirectory()) throw new Error(`not a directory: ${dirArg}`);
  const layout = DEFAULT_LAYOUT;
  const lstat = opts.lstat ?? ((p: string) => fsp.lstat(p));

  const conflicts: AdoptConflict[] = [];
  const untouched: { path: string; reason: string }[] = [];
  const warnings: AdoptWarning[] = [];
  const ops: AdoptOpX[] = [];
  const sources: [string, number, number][] = [];
  let groupCount = 0;
  let held = 0;

  // ---- fs access (read-only, exact names from readdir) ----
  const listCache = new Map<string, Ent[] | null>();
  async function list(rel: string): Promise<Ent[] | null> {
    if (listCache.has(rel)) return listCache.get(rel)!;
    let res: Ent[] | null = null;
    try {
      const abs = rel ? path.join(root, ...rel.split("/")) : root;
      const names = (await fsp.readdir(abs)).sort(cmp);
      res = [];
      for (const name of names) {
        const st = await lstat(path.join(abs, name));
        res.push({ name, kind: kindOf(st), dev: st.dev, mtimeMs: st.mtimeMs, size: st.size });
      }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        conflicts.push({ path: rel || ".", code: "unreadable", reason: `cannot read directory (${code ?? "error"})` });
      }
    }
    listCache.set(rel, res);
    return res;
  }

  const rootEntries = (await list("")) ?? [];
  const has = (name: string) => rootEntries.find((e) => e.name === name);

  // case-insensitive volume? (RAW vs raw are one directory)
  let ci = opts.caseInsensitive;
  if (ci === undefined) {
    ci = false;
    const probe = rootEntries.find((e) => /[A-Za-z]/.test(e.name) && e.name !== e.name.toLowerCase());
    if (probe) {
      const alt = probe.name.toLowerCase();
      if (!has(alt)) ci = await fsp.lstat(path.join(root, alt)).then(() => true, () => false);
    }
  }

  /** Is `rel` taken (considering case-insensitivity)? bad = a symlink or a non-directory in the way. */
  async function probeTarget(rel: string): Promise<{ exists: boolean; kind?: Kind; bad?: string; dev: number }> {
    let cur = "";
    let dev = rootSt.dev;
    const segs = rel.split("/");
    for (const [i, seg] of segs.entries()) {
      const entries = await list(cur);
      const ent = entries?.find((e) => e.name === seg) ?? (ci ? entries?.find((e) => e.name.toLowerCase() === seg.toLowerCase()) : undefined);
      if (!ent) return { exists: false, dev };
      const here = join(cur, ent.name);
      if (ent.kind === "symlink") return { exists: true, kind: "symlink", bad: `${here} is a symlink`, dev };
      if (i < segs.length - 1 && ent.kind !== "dir") return { exists: true, kind: ent.kind, bad: `${here} is not a directory`, dev };
      dev = ent.dev;
      cur = here;
      if (i === segs.length - 1) return { exists: true, kind: ent.kind, dev };
    }
    return { exists: true, dev };
  }

  // ---- manifest ----
  const manifestEnt = MANIFEST_FILES.map((f) => has(f)).find(Boolean);
  if (manifestEnt) {
    let verdict: string | null = null;
    if (manifestEnt.kind !== "file") verdict = `${manifestEnt.name} is not a regular file`;
    else {
      const parsed = parseManifest(await fsp.readFile(path.join(root, manifestEnt.name)));
      if (!parsed.ok) verdict = parsed.reason;
    }
    sources.push([manifestEnt.name, manifestEnt.mtimeMs, manifestEnt.size]);
    if (verdict) conflicts.push({ path: manifestEnt.name, code: "invalid_manifest", reason: `${verdict}; fix or remove it by hand, adopt will not touch it` });
    else {
      untouched.push({ path: manifestEnt.name, reason: "the project already has a valid manifest (template v1): nothing to adopt" });
      // BL-090: an adopted project with the flat pre-piece layout stays readable; adopt does not migrate it, it says so
      const parsed = parseManifest(await fsp.readFile(path.join(root, manifestEnt.name)));
      const flat = flatDirs(parsed.ok ? resolveLayout(parsed.manifest) : DEFAULT_LAYOUT);
      for (const d of [flat.deliveries, flat.previous, flat.final]) {
        const files = ((await list(d)) ?? []).filter((e) => e.kind === "file" && parseAssetName(e.name).ok && !e.name.startsWith("."));
        if (files.length)
          warnings.push({ path: d, code: "flat_layout", message: `${files.length} file(s) directly in ${d}/ (flat layout, before piece folders): still read, but each piece now has its own folder (${pieceDirs(parsed.ok ? resolveLayout(parsed.manifest) : DEFAULT_LAYOUT, "<piece>")[d === flat.final ? "final" : d === flat.previous ? "previous" : "deliveries"]}/); adopt does not migrate an adopted project, move them by hand` });
      }
    }
    return finish(verdict ? "blocked" : "already_adopted");
  }

  // ---- units ----
  const claims = new Map<string, string>(); // folded target -> from
  const accepted: { group: string; items: Item[] }[] = [];
  const mkdirWanted = new Set<string>();
  const pieces = new Set<string>();

  // checks one item; returns conflicts (does not claim)
  async function checkItem(it: Item): Promise<AdoptConflict[]> {
    const out: AdoptConflict[] = [];
    const bad = (code: AdoptConflictCode, reason: string) => out.push({ path: it.from, code, reason, to: it.to });
    if (it.ent.kind === "symlink") bad("symlink", "is a symlink; adopt never moves or follows symlinks");
    else if (it.ent.kind === "other") bad("special_file", "is not a regular file or directory");
    if (it.ent.dev !== rootSt.dev) bad("cross_volume", "lives on another volume than the project; a move would be a copy");
    const from = await safeResolve(root, it.from);
    if (!from.ok) bad("bad_target", `source path rejected (${from.code})`);
    const to = await safeResolve(root, it.to, { mustExist: false });
    if (!to.ok) bad("bad_target", `target path rejected (${to.code})`);
    const pt = await probeTarget(it.to);
    if (pt.bad) bad("bad_target", `target is blocked: ${pt.bad}`);
    else if (pt.exists) bad("collision", "the target already exists; adopt never overwrites");
    else if (pt.dev !== it.ent.dev && it.ent.dev === rootSt.dev) bad("cross_volume", "the target folder is on another volume");
    const folded = it.to.toLowerCase();
    if (claims.has(folded)) bad("collision", `another planned move targets the same path (${claims.get(folded)})`);
    return out;
  }

  async function walk(rel: string, depth: number, acc: { rel: string; mtimeMs: number; size: number }[], problems: string[]): Promise<void> {
    const entries = await list(rel);
    for (const e of entries ?? []) {
      const r = join(rel, e.name);
      if (e.kind === "symlink") problems.push(`${r} is a symlink`);
      else if (e.kind === "other") problems.push(`${r} is not a regular file`);
      else if (e.kind === "dir") {
        acc.push({ rel: r, mtimeMs: 0, size: 0 }); // dir mtimes are noise; names are in the hash
        if (depth < 50) await walk(r, depth + 1, acc, problems);
      } else acc.push({ rel: r, mtimeMs: e.mtimeMs, size: e.size });
    }
  }

  async function buildUnit(c: Cand, tdir: string): Promise<{ items: Item[]; extraUntouched: { path: string; reason: string }[]; extraConflicts: AdoptConflict[] }> {
    const items: Item[] = [{ from: c.rel, to: join(tdir, c.name), role: "asset", ent: c.ent }];
    const extraUntouched: { path: string; reason: string }[] = [];
    const extraConflicts: AdoptConflict[] = [];
    const siblings = (await list(c.dir)) ?? [];
    for (const e of siblings) {
      if (e.name === c.name || !e.name.startsWith(`${c.stem}.`)) continue;
      const rel = join(c.dir, e.name);
      const ext = e.name.slice(c.stem.length + 1).toLowerCase();
      if (candRels.has(rel)) continue; // another candidate, handled by its own group
      if (SIDE_EXT.has(ext) && e.kind !== "dir") items.push({ from: rel, to: join(tdir, e.name), role: "sidecar", ent: e });
      else extraUntouched.push({ path: rel, reason: `shares the stem of ${c.name} but is not a recognised sidecar (${[...SIDE_EXT].join(", ")}); stays where it is, check by hand` });
    }
    const revList = await list(join(c.dir, REVIEW_DIR_NAME));
    const rev = revList?.find((e) => e.name === c.stem);
    if (rev) {
      const from = join(c.dir, REVIEW_DIR_NAME, c.stem);
      const it: Item = { from, to: join(tdir, REVIEW_DIR_NAME, c.stem), role: "review", ent: rev };
      if (rev.kind === "dir") {
        const acc: { rel: string; mtimeMs: number; size: number }[] = [];
        const problems: string[] = [];
        await walk(from, 0, acc, problems);
        it.inside = acc;
        for (const pr of problems) extraConflicts.push({ path: from, code: "symlink", reason: `review contains ${pr}; adopt never moves symlinks or special files`, to: it.to });
        const inner = (await list(from)) ?? [];
        if (inner.some((e) => e.name === ".lock")) extraConflicts.push({ path: from, code: "locked", reason: "the review has a .lock (a Frameback process may be writing to it); close it and re-plan", to: it.to });
        const rj = inner.find((e) => e.name === REVIEW_FILE);
        if (rj && rj.kind === "file") {
          try {
            it.review = { json: JSON.parse(await fsp.readFile(path.join(root, ...from.split("/"), REVIEW_FILE), "utf8")) };
          } catch (e) {
            it.review = { unreadable: (e as Error).message };
          }
        }
      }
      items.push(it);
    }
    return { items, extraUntouched, extraConflicts };
  }

  // ---- RAW/ -> raw/ ----
  const rawEnt = rootEntries.find((e) => e.name === "RAW");
  if (rawEnt) {
    if (rawEnt.kind !== "dir") conflicts.push({ path: "RAW", code: rawEnt.kind === "symlink" ? "symlink" : "bad_target", reason: "RAW is not a plain directory" });
    else if (ci) untouched.push({ path: "RAW", reason: "RAW and raw are the same directory on this (case-insensitive) volume; no move is needed and adopt never renames; rename it to 'raw' by hand if you want the exact name" });
    else await planRaw(); // file by file; if raw/ also exists it is a merge and collisions are conflicts
  }
  async function planRaw(): Promise<void> {
    const acc: { rel: string; kind: Kind; ent: Ent }[] = [];
    const stack = ["RAW"];
    while (stack.length) {
      const cur = stack.pop()!;
      for (const e of (await list(cur)) ?? []) {
        const r = join(cur, e.name);
        if (e.name.startsWith(".")) untouched.push({ path: r, reason: "hidden file; stays in RAW/" });
        else if (e.kind === "dir") stack.push(r);
        else acc.push({ rel: r, kind: e.kind, ent: e });
      }
    }
    acc.sort((a, b) => cmp(a.rel, b.rel));
    for (const f of acc) {
      const it: Item = { from: f.rel, to: `${layout.raw}${f.rel.slice(3)}`, role: "asset", ent: f.ent };
      const problems = await checkItem(it);
      if (problems.length) conflicts.push(...problems);
      else {
        claims.set(it.to.toLowerCase(), it.from);
        accepted.push({ group: "raw", items: [it] });
      }
    }
  }

  // ---- versioned media in edit/ and the project root ----
  const cands: Cand[] = [];
  const scanDirs = [""];
  const workshopEnt = rootEntries.find((e) => e.name === layout.workshop);
  if (workshopEnt) {
    if (workshopEnt.kind === "dir") scanDirs.push(layout.workshop);
    else conflicts.push({ path: layout.workshop, code: workshopEnt.kind === "symlink" ? "symlink" : "bad_target", reason: `${layout.workshop} is not a plain directory; its content is not planned` });
  }
  const candRels = new Set<string>();
  for (const d of scanDirs) {
    for (const e of (await list(d)) ?? []) {
      if (e.kind === "dir") continue;
      const m = VIDEO_VERSIONED.exec(e.name);
      if (!m) continue;
      const mk = mediaKindOf(e.name);
      const type: Cand["type"] | null = mk === "video" ? "video" : mk === "image" && /(cover|thumb)/i.test(m.groups!.base) ? "cover" : null;
      if (!type) continue;
      const rel = join(d, e.name);
      if (!opts.includeFinalNamed && looksFinal(e.name)) {
        untouched.push({ path: rel, reason: "the name looks final; held back (with its sidecars and review) until you decide: approve it as final later, or re-plan with --include-final-named to treat it as a normal version" });
        warnings.push({ path: rel, code: "final_candidate", message: `'${e.name}' looks like a final render; adopt leaves it where it is unless you re-plan with --include-final-named` });
        continue;
      }
      candRels.add(rel);
      cands.push({ rel, dir: d, name: e.name, stem: m.groups!.stem, base: m.groups!.base, n: Number(m.groups!.n), type, ent: e });
    }
  }
  // subfolders holding versioned media are NOT moved: say so
  async function countVersioned(rel: string, depth: number, found: string[]): Promise<void> {
    for (const e of (await list(rel)) ?? []) {
      if (e.name.startsWith(".")) continue;
      if (e.kind === "dir") {
        if (e.name !== REVIEW_DIR_NAME && depth < MAX_SCAN_DEPTH) await countVersioned(join(rel, e.name), depth + 1, found);
      } else if (VIDEO_VERSIONED.test(e.name) && ["video", "image"].includes(mediaKindOf(e.name))) found.push(e.name);
    }
  }
  for (const d of scanDirs) {
    for (const e of (await list(d)) ?? []) {
      if (e.kind !== "dir" || e.name.startsWith(".") || e.name === REVIEW_DIR_NAME) continue;
      if (d === "" && [layout.raw, "RAW", layout.workshop, layout.context, layout.deliveries, layout.final].includes(e.name)) continue;
      const found: string[] = [];
      await countVersioned(join(d, e.name), 1, found);
      if (found.length)
        untouched.push({
          path: join(d, e.name),
          reason: `subfolder with ${found.length} versioned media file(s) (e.g. ${found.slice(0, 2).join(", ")}); not moved automatically, decide by hand (older versions could go to ${layout.deliveries}/<piece>/${layout.previous}/)`,
        });
    }
  }
  // orphan reviews
  for (const d of scanDirs) {
    const revs = await list(join(d, REVIEW_DIR_NAME));
    for (const r of revs ?? []) {
      if (r.kind !== "dir") continue;
      const hasVideo = (await list(d))?.some((e) => e.kind !== "dir" && e.name.startsWith(`${r.name}.`) && mediaKindOf(e.name) === "video");
      if (!hasVideo) untouched.push({ path: join(d, REVIEW_DIR_NAME, r.name), reason: "review without a video of the same stem next to it; left where it is" });
    }
  }

  // sub-folders of entregas/ that are not piece folders (`entregas/muestras/`): never touched, said once
  for (const e of (await list(layout.deliveries)) ?? []) {
    if (e.kind === "dir" && !e.name.startsWith(".") && e.name !== REVIEW_DIR_NAME && !PIECE_RE.test(e.name))
      untouched.push({ path: join(layout.deliveries, e.name), reason: `not a piece folder; adopt leaves it as it is (pieces go to ${layout.deliveries}/<piece>/)` });
  }

  // files already under final/ (put there by hand before adopting): never touched, never registered in `finals`
  // (a manifest pointer is written only by "Approve as final"); said once per folder, as a warning, not a conflict
  const finalDirs: string[] = [];
  const finalTop = (await list(layout.final)) ?? [];
  if (finalTop.some((e) => e.kind !== "dir" && !e.name.startsWith("."))) finalDirs.push(layout.final);
  for (const e of finalTop) if (e.kind === "dir" && !e.name.startsWith(".")) finalDirs.push(join(layout.final, e.name));
  for (const d of finalDirs) {
    const names = ((await list(d)) ?? []).filter((e) => e.kind !== "dir" && !e.name.startsWith(".")).map((e) => e.name);
    if (!names.length) continue;
    const outside = names.filter((n) => classify(join(d, n), { layout }).class !== "final");
    const shown = (xs: string[]) => xs.slice(0, 4).join(", ") + (xs.length > 4 ? `, … (${xs.length} in all)` : "");
    const piece = d === layout.final ? "<piece>" : d.slice(layout.final.length + 1);
    warnings.push({
      path: d,
      code: "final_by_hand",
      message:
        `${d}/ already holds ${names.length} file(s) put there by hand (${shown(names)}); adopt leaves them exactly as they are and does not register them in proyecto.json \`finals\`` +
        (outside.length ? `; ${outside.length} do not follow the naming convention and will show as unclassified` : "") +
        `. To register a final later: once that version is in ${layout.deliveries}/${piece}/ with a conventional name (…_${piece}_vNN.<ext>; a legacy name such as reel_v11.mp4 cannot be approved), "Approve as final" it in Frameback (a file already under the final name is moved to ${layout.final}/${piece}/.previous/, never overwritten); or rename the file by hand to the convention (…_${piece}_final.<ext>) — it then shows as the final, still without a pointer`,
    });
  }

  // group by (type, base)
  const groups = new Map<string, Cand[]>();
  for (const c of cands) {
    const k = `${c.type}:${c.base}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(c);
  }
  const hasDupVersions = (members: Cand[]) => new Set(members.map((c) => c.n)).size !== members.length;
  // BL-090: the piece of each group, decided before planning so that two bases on one piece are seen
  const pieceOfName = (c: Cand): string | null => {
    const parsed = parseAssetName(c.name);
    if (parsed.ok) return parsed.asset.piece;
    if (PIECE_RE.test(c.base)) return c.base;
    const first = c.base.split("_")[0];
    return PIECE_RE.test(first) ? first : null;
  };
  const groupPiece = new Map<string, string | null>();
  const videoBasesByPiece = new Map<string, string[]>();
  for (const [key, members] of groups) {
    const p = pieceOfName(members[0]);
    groupPiece.set(key, p);
    if (p && members[0].type === "video" && !hasDupVersions(members)) (videoBasesByPiece.get(p) ?? videoBasesByPiece.set(p, []).get(p)!).push(members[0].base);
  }
  const ambiguousPieces = new Set([...videoBasesByPiece].filter(([, bases]) => bases.length > 1).map(([p]) => p));
  const videoPieces = [...videoBasesByPiece.keys()].filter((p) => !ambiguousPieces.has(p));
  for (const [key, members] of groups) {
    if (members[0].type === "cover" && !groupPiece.get(key) && videoPieces.length === 1) groupPiece.set(key, videoPieces[0]);
  }

  for (const key of [...groups.keys()].sort(cmp)) {
    const members = groups.get(key)!;
    const seen = new Map<number, Cand>();
    const dups: Cand[] = [];
    for (const c of members) {
      if (seen.has(c.n)) dups.push(c, seen.get(c.n)!);
      else seen.set(c.n, c);
    }
    const piece = groupPiece.get(key) ?? null;
    if (!dups.length && (!piece || (members[0].type === "video" && ambiguousPieces.has(piece)))) {
      held++;
      const first = [...members].sort((a, b) => b.n - a.n)[0];
      if (!piece) {
        const hint = members[0].type === "video" ? "" : videoPieces.length > 1 ? ` (the plan has several pieces: ${videoPieces.join(", ")})` : " (the plan has no video piece)";
        warnings.push({ path: first.rel, code: "no_piece", message: `could not infer a piece (reel|yt|feed or <format>-<N>-<slug>) from '${first.base}'${hint}; held back with its sidecars and review: rename it to the convention or move it to ${layout.deliveries}/<piece>/ by hand` });
      } else {
        const bases = videoBasesByPiece.get(piece)!.slice().sort(cmp);
        warnings.push({ path: first.rel, code: "ambiguous_piece", message: `'${first.base}' and ${bases.filter((b) => b !== first.base).map((b) => `'${b}'`).join(", ")} would all be piece '${piece}'; held back: rename them to the convention (several pieces of one format are <format>-<N>-<slug>) or move them by hand` });
      }
      for (const c of members.sort((a, b) => cmp(a.rel, b.rel)))
        untouched.push({ path: c.rel, reason: piece ? `held back: piece '${piece}' is ambiguous (see warnings)` : "held back: no piece could be inferred from the name (see warnings)" });
      continue;
    }
    if (dups.length) {
      held++;
      const names = [...new Set(dups.map((c) => c.rel))].sort(cmp);
      for (const c of members.sort((a, b) => cmp(a.rel, b.rel)))
        untouched.push({ path: c.rel, reason: `ambiguous version order for '${c.base}': v${dups[0].n} appears more than once (${names.join(", ")}); the whole base is left alone, resolve by hand` });
      continue;
    }
    members.sort((a, b) => b.n - a.n);
    const built: { c: Cand; tdir: string; role: "current" | "previous"; items: Item[] }[] = [];
    const gConflicts: AdoptConflict[] = [];
    const gUntouched: { path: string; reason: string }[] = [];
    const dirs = pieceDirs(layout, piece!);
    for (const [i, c] of members.entries()) {
      const tdir = i === 0 ? dirs.deliveries : dirs.previous;
      const u = await buildUnit(c, tdir);
      built.push({ c, tdir, role: i === 0 ? "current" : "previous", items: u.items });
      gConflicts.push(...u.extraConflicts);
      gUntouched.push(...u.extraUntouched);
      // claims inside the group must see each other: check against a local claim set as we go
      for (const it of u.items) {
        gConflicts.push(...(await checkItem(it)));
        claims.set(`${it.to.toLowerCase()}`, it.from); // provisional (rolled back if the group is held)
      }
    }
    // roll back provisional claims, then decide
    for (const b of built) for (const it of b.items) claims.delete(it.to.toLowerCase());
    // within-group duplicate targets: checkItem saw the provisional claim, so they are already reported
    if (gConflicts.length) {
      held++;
      conflicts.push(...gConflicts);
      for (const b of built)
        untouched.push({ path: b.c.rel, reason: `kept in place with its sidecars and review: '${b.c.base}' has a conflict (see conflicts); it moves as a whole or not at all` });
      untouched.push(...gUntouched);
      continue;
    }
    groupCount++;
    untouched.push(...gUntouched);
    const gname = `${key.split(":")[0]}:${members[0].base}`;
    for (const b of built) {
      for (const it of b.items) claims.set(it.to.toLowerCase(), it.from);
      accepted.push({ group: `${gname}/${b.role}`, items: b.items });
      const parsed = parseAssetName(b.c.name);
      if (b.c.type === "video") pieces.add(piece!);
      if (!parsed.ok) {
        const cl = classify(join(b.tdir, b.c.name));
        warnings.push({ path: b.c.rel, code: "legacy_name", message: `'${b.c.name}' does not follow the naming convention (${parsed.reason}); adopt never renames, so it will show as ${cl.class} in ${b.tdir}/ until renamed` });
      }
    }
  }

  // ---- build ops ----
  const allMoves: { group: string; item: Item }[] = [];
  for (const a of accepted) for (const it of a.items) allMoves.push({ group: a.group, item: it });

  // mkdirs: layout dirs + parents of every target, minus what exists
  const wantDirs = [layout.raw, layout.context, layout.deliveries, layout.final];
  for (const d of wantDirs) mkdirWanted.add(d);
  for (const { item } of allMoves) {
    const parts = item.to.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) mkdirWanted.add(parts.slice(0, i).join("/"));
  }
  for (const d of mkdirWanted) {
    // parents (`entregas` of `entregas/reel/anteriores`) are implied
    const parts = d.split("/");
    for (let i = 1; i < parts.length; i++) mkdirWanted.add(parts.slice(0, i).join("/"));
  }
  const mk: string[] = [];
  for (const d of [...mkdirWanted].sort((a, b) => a.split("/").length - b.split("/").length || cmp(a, b))) {
    const pr = await probeTarget(d);
    if (pr.bad || (pr.exists && pr.kind !== "dir")) {
      conflicts.push({ path: d, code: "bad_target", reason: pr.bad ?? `${d} exists and is not a directory` });
      continue;
    }
    if (!pr.exists) mk.push(d);
  }
  for (const d of mk) ops.push({ op: "mkdir", to: d, why: wantDirs.includes(d) ? "template folder" : "target folder for a move", group: "project", role: "mkdir" });

  const orderIndex = (g: string) => (g === "raw" ? 0 : g.includes("/current") ? 1 : 2);
  const sorted = allMoves
    .map((m, i) => ({ ...m, i }))
    .sort((a, b) => orderIndex(a.group) - orderIndex(b.group) || cmp(a.group, b.group) || a.i - b.i);
  const moveMap = new Map<string, string>();
  for (const { group, item } of sorted) {
    const why =
      group === "raw"
        ? "RAW/ → raw/ (file by file)"
        : item.role === "asset"
          ? group.endsWith("/current")
            ? `latest version of '${group.split(":")[1].split("/")[0]}' → ${path.posix.dirname(item.to)}/`
            : `older version of '${group.split(":")[1].split("/")[0]}' → ${path.posix.dirname(item.to)}/`
          : item.role === "sidecar"
            ? "sidecar travels with its video"
            : "review (comments, state) travels with its video";
    ops.push({ op: "move", from: item.from, to: item.to, why, group, role: group === "raw" ? "raw" : item.role });
    moveMap.set(item.from, item.to);
    sources.push([item.from, item.ent.kind === "dir" ? 0 : item.ent.mtimeMs, item.ent.kind === "dir" ? 0 : item.ent.size]);
    for (const f of item.inside ?? []) sources.push([f.rel, f.mtimeMs, f.size]);
  }

  // manifest
  const folder = path.basename(root);
  const pf = parseProjectFolderName(folder);
  const manifest: Record<string, unknown> = { schemaVersion: 1, kind: MANIFEST_KIND, name: folder };
  if (/^\d{4}-\d{2}-\d{2}/.test(folder) && ProjectManifest.safeParse({ ...manifest, created: folder.slice(0, 10) }).success) manifest.created = folder.slice(0, 10);
  if (pieces.size) manifest.pieces = [...pieces].sort(cmp).map((id) => ({ id }));
  manifest.finals = {};
  if (!ProjectManifest.safeParse(manifest).success) throw new Error("internal: generated manifest is invalid");
  if (!pf.ok) warnings.push({ path: ".", code: "folder_name", message: `folder name '${folder}' does not follow YYYY-MM-DD_<topic>_<situation> (${pf.reason}); adopt never renames it` });
  ops.push({ op: "write-manifest", to: MANIFEST_FILES[0], why: "create the project manifest (name = folder, pieces inferred from names, finals empty)", group: "project", role: "manifest", content: manifest });

  // review.json rewrites
  const remap = (rel: string): string => {
    const exact = moveMap.get(rel);
    if (exact) return exact;
    for (const [from, to] of moveMap) if (rel.startsWith(`${from}/`)) return to + rel.slice(from.length);
    return rel;
  };
  for (const { group, item } of sorted) {
    if (item.role !== "review" || !item.review) continue;
    const jsonRel = join(item.from, REVIEW_FILE);
    if ("unreadable" in item.review) {
      warnings.push({ path: jsonRel, code: "review_unreadable", message: `review.json cannot be read (${item.review.unreadable}); the review dir moves with its video, but its internal paths could not be checked` });
      continue;
    }
    const edits: { field: string; from: string; to: string }[] = [];
    for (const fp of REVIEW_FIELDS) {
      let v: unknown = item.review.json;
      for (const k of fp) v = v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined;
      if (typeof v !== "string" || !v) continue;
      if (v.startsWith("/") || /^[a-zA-Z]:/.test(v)) {
        warnings.push({ path: jsonRel, code: "review_path_outside", message: `${fp.join(".")} is an absolute path; left as is` });
        continue;
      }
      const oldTarget = path.posix.normalize(path.posix.join("/p", item.from, v)).slice(3);
      if (oldTarget === ".." || oldTarget.startsWith("../") || !path.posix.normalize(path.posix.join("/p", item.from, v)).startsWith("/p/")) {
        warnings.push({ path: jsonRel, code: "review_path_outside", message: `${fp.join(".")} ('${v}') points outside the project; left as is` });
        continue;
      }
      const newTarget = remap(oldTarget);
      const nv = path.posix.relative(path.posix.join("/p", item.to), path.posix.join("/p", newTarget));
      if (nv !== v) edits.push({ field: fp.join("."), from: v, to: nv });
    }
    if (edits.length)
      ops.push({ op: "rewrite-review", from: jsonRel, to: join(item.to, REVIEW_FILE), why: "relative paths inside review.json would dangle after the move", group, role: "rewrite", edits, backup: `${join(item.to, REVIEW_FILE)}.bak` });
  }

  return finish(conflicts.length ? "partial" : "ready");

  // ---- finish ----
  function finish(status: AdoptStatus): AdoptPlanX {
    const moves = ops.filter((o) => o.op === "move").length;
    const uniq = new Set<string>();
    for (const o of ops) if (o.op === "move") {
      if (uniq.has(o.from!)) throw new Error(`internal: duplicate source ${o.from}`);
      uniq.add(o.from!);
    }
    untouched.sort((a, b) => cmp(a.path, b.path) || cmp(a.reason, b.reason));
    conflicts.sort((a, b) => cmp(a.path, b.path) || cmp(a.code, b.code));
    warnings.sort((a, b) => cmp(a.path, b.path) || cmp(a.code, b.code));
    sources.sort((a, b) => cmp(a[0], b[0]));
    const body = {
      version: ADOPT_PLAN_VERSION as typeof ADOPT_PLAN_VERSION,
      status,
      ops,
      untouched,
      conflicts,
      warnings,
      summary: {
        mkdirs: ops.filter((o) => o.op === "mkdir").length,
        moves,
        rewrites: ops.filter((o) => o.op === "rewrite-review").length,
        manifest: ops.some((o) => o.op === "write-manifest"),
        groups: groupCount,
        held,
        conflicts: conflicts.length,
        untouched: untouched.length,
      },
    };
    const planHash = createHash("sha256").update(JSON.stringify(opts.includeFinalNamed ? { plan: body, sources, includeFinalNamed: true } : { plan: body, sources })).digest("hex");
    return { path: root, planHash, ...body };
  }
}
