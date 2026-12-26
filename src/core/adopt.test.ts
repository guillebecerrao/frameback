import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, lstatSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { planAdopt, type AdoptPlanX } from "./adopt.js";
import { buildFlatReel, buildPreviewMadre, put, review } from "./__fixtures__/adopt-legacy.js";
import { parseManifest } from "./project.js";
import { reviewDirForVideo } from "./store.js";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "fb-adopt-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** every entry under root: path, kind, size, mtime, content hash (files) */
function snapshot(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const st = lstatSync(abs);
      const rel = path.relative(root, abs);
      if (st.isSymbolicLink()) out.push(`${rel}|link`);
      else if (st.isDirectory()) {
        out.push(`${rel}|dir|${st.mtimeMs}`);
        walk(abs);
      } else out.push(`${rel}|file|${st.size}|${st.mtimeMs}|${createHash("sha1").update(readFileSync(abs)).digest("hex")}`);
    }
  };
  walk(root);
  return out;
}
const files = (root: string): string[] => snapshot(root).filter((l) => l.includes("|file|")).map((l) => l.split("|")[0]);

function caseInsensitiveFs(): boolean {
  const d = mkdtempSync(path.join(os.tmpdir(), "fb-ci-"));
  try {
    writeFileSync(path.join(d, "Ab"), "");
    return existsSync(path.join(d, "aB"));
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}

/** The fixtures have a `RAW/` folder. Where the disk tells it from `raw/` (Linux) its files move; where it does not (macOS)
 *  they already are in place. The lists below leave them out. */
const rawMoves = !caseInsensitiveFs();
const allMoves = (p: AdoptPlanX) => p.ops.filter((o) => o.op === "move").map((o) => `${o.from} -> ${o.to}`);
const moves = (p: AdoptPlanX) => p.ops.filter((o) => o.op === "move" && !(rawMoves && o.from!.startsWith("RAW/"))).map((o) => `${o.from} -> ${o.to}`);

/** invariants that must hold for EVERY plan */
function assertInvariants(root: string, p: AdoptPlanX) {
  const froms = new Set<string>();
  const tos = new Set<string>();
  for (const o of p.ops) {
    expect(["mkdir", "move", "write-manifest", "rewrite-review"]).toContain(o.op); // never delete / rename / copy
    for (const rel of [o.from, o.to].filter(Boolean) as string[]) {
      expect(rel.startsWith("/") || rel.split("/").includes("..") || rel.includes("\\")).toBe(false);
    }
    if (o.op === "move") {
      expect(path.posix.basename(o.to)).toBe(path.posix.basename(o.from!)); // never renames
      expect(froms.has(o.from!)).toBe(false);
      expect(tos.has(o.to.toLowerCase())).toBe(false);
      froms.add(o.from!);
      tos.add(o.to.toLowerCase());
      expect(existsSync(path.join(root, o.from!))).toBe(true);
      expect(existsSync(path.join(root, o.to))).toBe(false); // never overwrites
    }
  }
  // sources and targets are never nested in each other
  for (const f of froms) for (const g of froms) if (f !== g) expect(g.startsWith(`${f}/`)).toBe(false);
}

/** minimal executor, test-only: proves the plan is applicable and loses nothing */
function applyForTest(root: string, p: AdoptPlanX) {
  for (const o of p.ops) {
    if (o.op === "mkdir") mkdirSync(path.join(root, o.to), { recursive: true });
    else if (o.op === "move") renameSync(path.join(root, o.from!), path.join(root, o.to));
    else if (o.op === "write-manifest") writeFileSync(path.join(root, o.to), JSON.stringify(o.content));
    else if (o.op === "rewrite-review") {
      const f = path.join(root, o.to);
      const j = JSON.parse(readFileSync(f, "utf8"));
      for (const e of o.edits!) {
        const keys = e.field.split(".");
        let cur = j;
        for (const k of keys.slice(0, -1)) cur = cur[k];
        expect(cur[keys.at(-1)!]).toBe(e.from);
        cur[keys.at(-1)!] = e.to;
      }
      writeFileSync(f, JSON.stringify(j));
    }
  }
}

describe("planAdopt: dry-run writes nothing", () => {
  it("leaves the tree identical (paths, sizes, mtimes, content) for both fixtures", async () => {
    const a = buildFlatReel(tmp);
    const b = buildPreviewMadre(tmp);
    const before = [snapshot(a), snapshot(b)];
    await planAdopt(a);
    await planAdopt(b);
    expect([snapshot(a), snapshot(b)]).toEqual(before);
  });

  it("the CLI prints the plan (text and --json) and writes nothing", () => {
    const a = buildFlatReel(tmp);
    const before = snapshot(a);
    const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", path.join(pkgRoot, "src/cli/index.ts"), "adopt", a, ...args], { cwd: pkgRoot, encoding: "utf8", timeout: 30_000 });
    const text = run();
    expect(text.status).toBe(0);
    expect(text.stdout).toMatch(/status: ready +planHash: [0-9a-f]{64}/);
    expect(text.stdout).toContain("edit/reel_v3.mp4  ->  entregas/reel/reel_v3.mp4");
    expect(text.stdout).toContain("Nothing was written.");
    const json = run("--json");
    expect(json.status).toBe(0);
    const plan = JSON.parse(json.stdout) as AdoptPlanX;
    expect(plan.status).toBe("ready");
    expect(plan.planHash).toMatch(/^[0-9a-f]{64}$/);
    expect(plan.ops.length).toBeGreaterThan(0);
    expect(snapshot(a)).toEqual(before);
  }, 60_000);

  it("errors on a missing directory", async () => {
    await expect(planAdopt(path.join(tmp, "nope"))).rejects.toThrow(/not a directory/);
  });
});

describe("layout A: flat edit/ with reel_vN, review/<stem>/ and _reemplazados/", () => {
  it("latest to entregas/reel/, the rest to entregas/reel/anteriores/, each with sidecars and review", async () => {
    const root = buildFlatReel(tmp);
    const p = await planAdopt(root);
    expect(p.status).toBe("ready");
    assertInvariants(root, p);
    const m = moves(p);
    expect(m).toEqual([
      "edit/reel_v3.mp4 -> entregas/reel/reel_v3.mp4",
      "edit/reel_v3.srt -> entregas/reel/reel_v3.srt",
      "edit/reel_v3.timeline.json -> entregas/reel/reel_v3.timeline.json",
      "edit/review/reel_v3 -> entregas/reel/review/reel_v3",
      "edit/reel_v2.mp4 -> entregas/reel/anteriores/reel_v2.mp4",
      "edit/reel_v2.srt -> entregas/reel/anteriores/reel_v2.srt",
      "edit/review/reel_v2 -> entregas/reel/anteriores/review/reel_v2",
      "edit/reel_v1.mp4 -> entregas/reel/anteriores/reel_v1.mp4",
      "edit/review/reel_v1 -> entregas/reel/anteriores/review/reel_v1",
    ]);
    // dirs created: template + the review parents
    expect(p.ops.filter((o) => o.op === "mkdir").map((o) => o.to)).toEqual(
      expect.arrayContaining(["contexto", "entregas", "final", "entregas/reel", "entregas/reel/anteriores", "entregas/reel/review", "entregas/reel/anteriores/review"]),
    );
    // ambiguous things are untouched with a reason, nothing silently dropped
    const un = Object.fromEntries(p.untouched.map((u) => [u.path, u.reason]));
    expect(un["edit/_reemplazados"]).toMatch(/versioned media/);
    expect(un["edit/thumbnail"]).toMatch(/versioned media/);
    expect(p.conflicts).toEqual([]);
    // manifest
    const mf = p.ops.find((o) => o.op === "write-manifest")!;
    expect(parseManifest(JSON.stringify(mf.content)).ok).toBe(true);
    expect(mf.content).toMatchObject({ name: "2026-11-10_ia_reel-demo", created: "2026-11-10", pieces: [{ id: "reel" }], finals: {} });
    // legacy names are flagged, never renamed
    expect(p.warnings.filter((w) => w.code === "legacy_name")).toHaveLength(3);
  });

  it("rewrites only the review.json paths that would dangle (previous/nextVideo/edl source)", async () => {
    const root = buildFlatReel(tmp);
    const p = await planAdopt(root);
    const rw = Object.fromEntries(p.ops.filter((o) => o.op === "rewrite-review").map((o) => [o.to, o]));
    expect(rw["entregas/reel/anteriores/review/reel_v2/review.json"].edits).toEqual([
      { field: "nextVideo", from: "../../reel_v3.mp4", to: "../../../reel_v3.mp4" },
      { field: "timeline.sourceFile", from: "../../edl.json", to: "../../../../../edit/edl.json" },
    ]);
    expect(rw["entregas/reel/anteriores/review/reel_v2/review.json"].backup).toBe("entregas/reel/anteriores/review/reel_v2/review.json.bak");
    expect(rw["entregas/reel/review/reel_v3/review.json"].edits).toEqual([{ field: "timeline.sourceFile", from: "../../edl.json", to: "../../../../edit/edl.json" }]);
    expect(Object.keys(rw)).toHaveLength(3); // video.file stays valid (video and review move together)
  });

  it("applying the plan loses no file, keeps reviews openable and every path resolvable", async () => {
    const root = buildFlatReel(tmp);
    const before = files(root).sort();
    const p = await planAdopt(root);
    applyForTest(root, p);
    const after = files(root);
    // every old file exists exactly once (moved) except the manifest which is new
    const moved = new Map(p.ops.filter((o) => o.op === "move").map((o) => [o.from!, o.to]));
    const expected = before
      .map((f) => {
        for (const [from, to] of moved) {
          if (f === from) return to;
          if (f.startsWith(`${from}/`)) return to + f.slice(from.length);
        }
        return f;
      })
      .concat("proyecto.json")
      .sort();
    expect(after.sort()).toEqual(expected);
    // `frameback open entregas/reel/anteriores/reel_v2.mp4` finds its review and its comments
    const rd = reviewDirForVideo(path.join(root, "entregas/reel/anteriores/reel_v2.mp4"));
    expect(existsSync(path.join(rd, "review.json"))).toBe(true);
    expect(readdirSync(path.join(rd, "comments")).sort()).toEqual(["c1.json", "c2.json"]);
    const r = JSON.parse(readFileSync(path.join(rd, "review.json"), "utf8"));
    expect(existsSync(path.resolve(rd, r.video.file))).toBe(true);
    expect(existsSync(path.resolve(rd, r.nextVideo))).toBe(true);
    expect(existsSync(path.resolve(rd, r.timeline.sourceFile))).toBe(true);
    // the manifest parses and a second plan says "already adopted"
    expect((await planAdopt(root)).status).toBe("already_adopted");
  });
});

describe("layout B: preview_madre_v3 + edl/timeline sidecars", () => {
  it("BL-090: no piece can be inferred (preview_madre, cover_charla): held back with a warning, nothing moves", async () => {
    const root = buildPreviewMadre(tmp);
    const p = await planAdopt(root);
    assertInvariants(root, p);
    expect(moves(p)).toEqual([]);
    expect(p.ops.filter((o) => o.op === "rewrite-review")).toEqual([]);
    expect(p.warnings.filter((w) => w.code === "no_piece").map((w) => w.path)).toEqual(["edit/cover_charla_v2.png", "edit/preview_madre_v3.mp4"]);
    const un = Object.fromEntries(p.untouched.map((u) => [u.path, u.reason]));
    expect(un["edit/preview_madre_v2.mp4"]).toMatch(/no piece/);
    expect(un["edit/preview_madre_v3.mp4"]).toMatch(/no piece/);
    expect(p.summary.held).toBe(2);
    // BL-053 decision 3: a final-looking render is held back with a warning
    expect(p.untouched.find((u) => u.path === "edit/final_charla_v4.mp4")?.reason).toMatch(/looks final/);
    expect(p.warnings.find((w) => w.path === "edit/final_charla_v4.mp4")?.code).toBe("final_candidate");
  });

  it("BL-090: with a piece prefix (reel_madre_vN → reel) it moves to entregas/reel/ with sidecars and review; the cover follows the only piece", async () => {
    const root = buildPreviewMadre(tmp);
    for (const f of ["preview_madre_v2.mp4", "preview_madre_v3.mp4", "preview_madre_v3.srt", "preview_madre_v3.timeline.json"]) renameSync(path.join(root, "edit", f), path.join(root, "edit", f.replace("preview_", "reel_")));
    renameSync(path.join(root, "edit/review/preview_madre_v3"), path.join(root, "edit/review/reel_madre_v3"));
    const p = await planAdopt(root);
    assertInvariants(root, p);
    expect(moves(p)).toEqual([
      "edit/cover_charla_v2.png -> entregas/reel/cover_charla_v2.png",
      "edit/cover_charla_v2.json -> entregas/reel/cover_charla_v2.json",
      "edit/reel_madre_v3.mp4 -> entregas/reel/reel_madre_v3.mp4",
      "edit/reel_madre_v3.srt -> entregas/reel/reel_madre_v3.srt",
      "edit/reel_madre_v3.timeline.json -> entregas/reel/reel_madre_v3.timeline.json",
      "edit/review/reel_madre_v3 -> entregas/reel/review/reel_madre_v3",
      "edit/reel_madre_v2.mp4 -> entregas/reel/anteriores/reel_madre_v2.mp4",
    ]);
    expect(moves(p).join()).not.toMatch(/edl|transcript|check_frames/);
    expect(p.warnings.some((w) => w.code === "no_piece")).toBe(false);
    expect((p.ops.find((o) => o.op === "write-manifest")!.content as { pieces: unknown }).pieces).toEqual([{ id: "reel" }]);
  });
});

describe("BL-090: pieces, non-piece folders, flat projects", () => {
  it("two video bases on one piece (reel_vN + reel_madre_vN) are ambiguous: both held back, nothing guessed", async () => {
    const root = buildFlatReel(tmp);
    put(root, "edit/reel_madre_v1.mp4");
    put(root, "edit/reel_madre_v2.mp4");
    const p = await planAdopt(root);
    expect(moves(p).filter((m) => !m.startsWith("RAW/"))).toEqual([]);
    expect(p.warnings.filter((w) => w.code === "ambiguous_piece").map((w) => w.path)).toEqual(["edit/reel_madre_v2.mp4", "edit/reel_v3.mp4"]);
    expect(p.untouched.filter((u) => /ambiguous/.test(u.reason)).map((u) => u.path)).toEqual(["edit/reel_madre_v1.mp4", "edit/reel_madre_v2.mp4", "edit/reel_v1.mp4", "edit/reel_v2.mp4", "edit/reel_v3.mp4"]);
  });

  it("several pieces with the convention go each to its folder; a cover of no piece is held when there are several", async () => {
    const root = path.join(tmp, "2026-11-20_ia_charla");
    put(root, "brief.md");
    put(root, "edit/ia_charla_yt_v01.mp4");
    put(root, "edit/ia_charla_yt_v02.mp4");
    put(root, "edit/ia_charla_reel-1-hook_v01.mp4");
    put(root, "edit/ia_charla_reel-2-consejo_v03.mp4");
    put(root, "edit/ia_charla_yt_thumb-16x9_v01.jpg");
    put(root, "edit/cover_A_v1.png");
    const p = await planAdopt(root);
    assertInvariants(root, p);
    expect(moves(p).sort()).toEqual([
      "edit/ia_charla_reel-1-hook_v01.mp4 -> entregas/reel-1-hook/ia_charla_reel-1-hook_v01.mp4",
      "edit/ia_charla_reel-2-consejo_v03.mp4 -> entregas/reel-2-consejo/ia_charla_reel-2-consejo_v03.mp4",
      "edit/ia_charla_yt_thumb-16x9_v01.jpg -> entregas/yt/ia_charla_yt_thumb-16x9_v01.jpg",
      "edit/ia_charla_yt_v01.mp4 -> entregas/yt/anteriores/ia_charla_yt_v01.mp4",
      "edit/ia_charla_yt_v02.mp4 -> entregas/yt/ia_charla_yt_v02.mp4",
    ]);
    // the conventional thumb goes with its piece; a free-named cover cannot pick one of three pieces
    expect(p.warnings.find((w) => w.path === "edit/cover_A_v1.png")).toMatchObject({ code: "no_piece" });
  });

  it("entregas/muestras (not a piece folder) is untouched, never a target, and does not collide", async () => {
    const root = buildFlatReel(tmp);
    put(root, "entregas/muestras/01_graficos.mp4");
    put(root, "entregas/muestras/LEEME.md");
    const before = snapshot(path.join(root, "entregas/muestras"));
    const p = await planAdopt(root);
    expect(p.status).toBe("ready");
    expect(p.untouched.find((u) => u.path === "entregas/muestras")?.reason).toMatch(/not a piece folder/);
    for (const o of p.ops) for (const r of [o.from, o.to]) expect((r ?? "").startsWith("entregas/muestras")).toBe(false);
    applyForTest(root, p);
    expect(snapshot(path.join(root, "entregas/muestras"))).toEqual(before);
  });

  it("a final/reel/ made by hand (names outside the convention) is untouched, not registered, reported as a warning", async () => {
    const root = buildFlatReel(tmp);
    for (const f of ["final_reels_v11.mp4", "final_reels_v11.srt", "portada_reel_final.jpg", "final_reels_v11_solo-voz.mp4"]) put(root, `final/reel/${f}`, f);
    const before = snapshot(path.join(root, "final"));
    const p = await planAdopt(root);
    expect(p.status).toBe("ready");
    expect(p.conflicts).toEqual([]);
    const w = p.warnings.find((x) => x.code === "final_by_hand")!;
    expect(w.path).toBe("final/reel");
    expect(w.message).toMatch(/4 file\(s\).*final_reels_v11\.mp4.*does not register|leaves them exactly as they are/);
    expect(w.message).toMatch(/Approve as final/);
    for (const o of p.ops) for (const r of [o.from, o.to]) expect((r ?? "").startsWith("final/")).toBe(false);
    expect(p.ops.some((o) => o.op === "mkdir" && o.to === "final")).toBe(false);
    expect((p.ops.find((o) => o.op === "write-manifest")!.content as { finals: unknown }).finals).toEqual({});
    applyForTest(root, p);
    expect(snapshot(path.join(root, "final"))).toEqual(before);
  });

  it("an adopted project with the flat layout: already_adopted + a flat_layout warning (still read, not migrated)", async () => {
    const root = path.join(tmp, "2026-11-20_ia_plano");
    put(root, "proyecto.json", { schemaVersion: 1, kind: "frameback.project" });
    put(root, "entregas/ia_plano_reel_v02.mp4");
    put(root, "entregas/anteriores/ia_plano_reel_v01.mp4");
    put(root, "final/ia_plano_reel_final.mp4");
    const p = await planAdopt(root);
    expect(p.status).toBe("already_adopted");
    expect(p.ops).toEqual([]);
    expect(p.warnings.map((w) => `${w.code}:${w.path}`)).toEqual(["flat_layout:entregas", "flat_layout:entregas/anteriores", "flat_layout:final"]);
    expect(p.warnings[0].message).toMatch(/entregas\/<piece>\//);
  });
});

describe("naming convention files", () => {
  it("conforming names produce no legacy warning and fill manifest pieces", async () => {
    const root = path.join(tmp, "2026-11-20_ia_entrevista");
    put(root, "brief.md");
    put(root, "edit/ia_entrevista_reel-1-hook_v01.mp4");
    put(root, "edit/ia_entrevista_reel-1-hook_v02.mp4");
    put(root, "edit/ia_entrevista_reel-2-backstage_v01.mp4");
    put(root, "edit/ia_entrevista_yt_v03.mp4");
    const p = await planAdopt(root);
    expect(p.warnings).toEqual([]);
    const mf = p.ops.find((o) => o.op === "write-manifest")!;
    expect((mf.content as { pieces: { id: string }[] }).pieces.map((x) => x.id)).toEqual(["reel-1-hook", "reel-2-backstage", "yt"]);
    expect(moves(p)).toContain("edit/ia_entrevista_reel-1-hook_v01.mp4 -> entregas/reel-1-hook/anteriores/ia_entrevista_reel-1-hook_v01.mp4");
    expect(moves(p)).toContain("edit/ia_entrevista_yt_v03.mp4 -> entregas/yt/ia_entrevista_yt_v03.mp4");
  });
});

describe("conflicts and ambiguity are flagged, never guessed", () => {
  it("collision: an existing target holds the whole base back (nothing half-moved)", async () => {
    const root = buildFlatReel(tmp);
    put(root, "entregas/reel/reel_v3.mp4", "other");
    const p = await planAdopt(root);
    expect(p.status).toBe("partial");
    expect(p.conflicts.map((c) => [c.path, c.code])).toEqual([["edit/reel_v3.mp4", "collision"]]);
    expect(moves(p)).toEqual([]); // the whole 'reel' base is held, including v1/v2 and their reviews
    expect(p.untouched.filter((u) => /kept in place/.test(u.reason)).map((u) => u.path)).toEqual(["edit/reel_v1.mp4", "edit/reel_v2.mp4", "edit/reel_v3.mp4"]);
    assertInvariants(root, p);
  });

  it("symlinks (video, sidecar, inside a review) are conflicts", async () => {
    const root = buildFlatReel(tmp);
    rmSync(path.join(root, "edit/reel_v3.srt"));
    symlinkSync(path.join(root, "edit/reel_v2.srt"), path.join(root, "edit/reel_v3.srt"));
    symlinkSync(path.join(root, "brief.md"), path.join(root, "edit/review/reel_v1/link.json"));
    const p = await planAdopt(root);
    const codes = p.conflicts.map((c) => `${c.path}:${c.code}`);
    expect(codes).toContain("edit/reel_v3.srt:symlink");
    expect(codes).toContain("edit/review/reel_v1:symlink");
    expect(moves(p)).toEqual([]);
  });

  it("a symlinked edit/ is a conflict and its content is not planned", async () => {
    const root = path.join(tmp, "2026-11-01_ia_x");
    put(root, "brief.md");
    put(tmp, "real-edit/reel_v1.mp4");
    symlinkSync(path.join(tmp, "real-edit"), path.join(root, "edit"));
    const p = await planAdopt(root);
    expect(p.conflicts).toEqual([expect.objectContaining({ path: "edit", code: "symlink" })]);
    expect(moves(p)).toEqual([]);
  });

  it("a target folder that is a symlink or a file blocks", async () => {
    const root = buildFlatReel(tmp);
    put(tmp, "elsewhere/keep.txt");
    symlinkSync(path.join(tmp, "elsewhere"), path.join(root, "entregas"));
    const p = await planAdopt(root);
    expect(p.conflicts.some((c) => c.code === "bad_target")).toBe(true);
    expect(moves(p)).toEqual([]);
  });

  it("a locked review (.lock) is a conflict", async () => {
    const root = buildFlatReel(tmp);
    mkdirSync(path.join(root, "edit/review/reel_v3/.lock"));
    const p = await planAdopt(root);
    expect(p.conflicts.map((c) => `${c.path}:${c.code}`)).toEqual(["edit/review/reel_v3:locked"]);
    expect(moves(p)).toEqual([]);
  });

  it("another volume (simulated st_dev) is a conflict", async () => {
    const root = buildFlatReel(tmp);
    const p = await planAdopt(root, {
      lstat: async (abs) => {
        const st = lstatSync(abs);
        return abs.endsWith("reel_v2.srt") ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { dev: st.dev + 1 }) : st;
      },
    });
    expect(p.conflicts).toEqual([expect.objectContaining({ path: "edit/reel_v2.srt", code: "cross_volume" })]);
    expect(moves(p)).toEqual([]);
  });

  it("the same version twice (root and edit/) leaves the whole base untouched", async () => {
    const root = buildFlatReel(tmp);
    put(root, "reel_v2.mp4", "dup");
    const p = await planAdopt(root);
    expect(moves(p)).toEqual([]);
    const reasons = p.untouched.filter((u) => /ambiguous version order/.test(u.reason)).map((u) => u.path);
    expect(reasons).toEqual(["edit/reel_v1.mp4", "edit/reel_v2.mp4", "edit/reel_v3.mp4", "reel_v2.mp4"]);
  });

  it("an unrecognised file with the video's stem is untouched, with a reason", async () => {
    const root = buildFlatReel(tmp);
    put(root, "edit/reel_v3.wav");
    const p = await planAdopt(root);
    expect(p.untouched.find((u) => u.path === "edit/reel_v3.wav")?.reason).toMatch(/not a recognised sidecar/);
    expect(moves(p)).not.toContain("edit/reel_v3.wav -> entregas/reel/reel_v3.wav");
  });

  it("an orphan review is untouched; an unreadable review.json warns but still travels", async () => {
    const root = buildFlatReel(tmp);
    review(root, "edit", "ghost_v9");
    writeFileSync(path.join(root, "edit/review/reel_v3/review.json"), "{not json");
    const p = await planAdopt(root);
    expect(p.untouched.find((u) => u.path === "edit/review/ghost_v9")?.reason).toMatch(/review without a video/);
    expect(p.warnings.some((w) => w.code === "review_unreadable")).toBe(true);
    expect(moves(p)).toContain("edit/review/reel_v3 -> entregas/reel/review/reel_v3");
  });

  it("an existing valid manifest = nothing to adopt; an invalid one blocks", async () => {
    const a = buildFlatReel(tmp);
    put(a, "proyecto.json", { schemaVersion: 1, kind: "frameback.project" });
    const pa = await planAdopt(a);
    expect(pa.status).toBe("already_adopted");
    expect(pa.ops).toEqual([]);
    const b = buildPreviewMadre(tmp);
    put(b, "frameback.project.json", "{oops");
    const pb = await planAdopt(b);
    expect(pb.status).toBe("blocked");
    expect(pb.conflicts[0]).toMatchObject({ path: "frameback.project.json", code: "invalid_manifest" });
    expect(pb.ops).toEqual([]);
  });
});

describe("RAW/ -> raw/", () => {
  it("on a case-insensitive volume RAW is left (same directory); forced, it is untouched with the reason", async () => {
    const root = buildFlatReel(tmp);
    const p = await planAdopt(root, { caseInsensitive: true });
    expect(p.untouched.find((u) => u.path === "RAW")?.reason).toMatch(/case-insensitive/);
    expect(allMoves(p).some((m) => m.startsWith("RAW/"))).toBe(false);
  });

  it("treated as case-sensitive, RAW/ moves file by file into raw/ (hidden files stay)", async () => {
    const root = buildFlatReel(tmp);
    const p = await planAdopt(root, { caseInsensitive: false });
    expect(allMoves(p).filter((m) => m.startsWith("RAW/"))).toEqual([
      "RAW/audio/voz-001.wav -> raw/audio/voz-001.wav",
      "RAW/cam-a-001.mp4 -> raw/cam-a-001.mp4",
      "RAW/cam-b-001.mp4 -> raw/cam-b-001.mp4",
    ]);
    expect(p.ops.filter((o) => o.op === "mkdir").map((o) => o.to)).toEqual(expect.arrayContaining(["raw", "raw/audio"]));
    expect(p.untouched.find((u) => u.path === "RAW/.DS_Store")?.reason).toMatch(/hidden/);
  });

  it.skipIf(caseInsensitiveFs())("on a case-sensitive volume RAW/ moves file by file; collisions are conflicts", async () => {
    const root = buildFlatReel(tmp);
    put(root, "raw/cam-a-001.mp4", "already here");
    const p = await planAdopt(root);
    expect(allMoves(p)).toContain("RAW/cam-b-001.mp4 -> raw/cam-b-001.mp4");
    expect(allMoves(p)).toContain("RAW/audio/voz-001.wav -> raw/audio/voz-001.wav");
    expect(p.conflicts.map((c) => `${c.path}:${c.code}`)).toEqual(["RAW/cam-a-001.mp4:collision"]);
    expect(p.untouched.find((u) => u.path === "RAW/.DS_Store")).toBeTruthy();
    assertInvariants(root, p);
  });
});

describe("planHash", () => {
  it("is stable for the same disk, and equal for an identical rebuilt tree", async () => {
    const root = buildFlatReel(tmp);
    const a = await planAdopt(root);
    const b = await planAdopt(root);
    expect(b).toEqual(a);
    const tmp2 = mkdtempSync(path.join(os.tmpdir(), "fb-adopt2-"));
    try {
      expect((await planAdopt(buildFlatReel(tmp2))).planHash).toBe(a.planHash);
    } finally {
      rmSync(tmp2, { recursive: true, force: true });
    }
  });

  it("changes when the mtime of a moved source (file, sidecar or inside a review) changes", async () => {
    const root = buildFlatReel(tmp);
    const base = (await planAdopt(root)).planHash;
    const seen = new Set([base]);
    for (const rel of ["edit/reel_v2.mp4", "edit/reel_v3.srt", "edit/review/reel_v1/comments/c1.json", "edit/review/reel_v3/review.json"]) {
      const t = new Date("2026-11-02T00:00:00Z");
      utimesSync(path.join(root, rel), t, t);
      const h = (await planAdopt(root)).planHash;
      expect(seen.has(h)).toBe(false);
      seen.add(h);
      const e = new Date("2026-11-01T12:00:00Z");
      utimesSync(path.join(root, rel), e, e);
      expect((await planAdopt(root)).planHash).toBe(base);
    }
  });

  it("changes when the plan changes (a new file appears)", async () => {
    const root = buildFlatReel(tmp);
    const base = (await planAdopt(root)).planHash;
    put(root, "edit/reel_v4.mp4");
    expect((await planAdopt(root)).planHash).not.toBe(base);
  });
});
