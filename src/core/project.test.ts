import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ASSET_NAME_RE,
  DEFAULT_LAYOUT,
  MAX_MANIFEST_BYTES,
  checkRelPath,
  classify,
  discover,
  flatDirs,
  isReviewableVideo,
  listShowcaseDirs,
  locateShowcaseDir,
  pieceDirs,
  legacyVersionOf,
  parseAssetName,
  parseManifest,
  parseProjectFolderName,
  resolveLayout,
  safeResolve,
  type AssetClass,
  type DirEntryLike,
  type DiscoverFs,
  type ProjectLayout,
} from "./project.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__/projects/root");
const TEMPLATE = "clientes/2026-11-20_ia_entrevista-calle";

// ------------------------------------------------------------------ manifest --

describe("ProjectManifest", () => {
  it("parses the template fixture manifest", () => {
    const r = parseManifest(readFileSync(path.join(FIXTURE, TEMPLATE, "proyecto.json")));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.manifest.name).toBe("ia_entrevista-calle");
    expect(r.manifest.pieces?.map((p) => p.id)).toEqual(["reel", "reel-2-backstage", "yt"]);
    expect(r.manifest.finals?.reel?.video?.file).toBe("final/ia_entrevista-calle_reel_final.mp4");
    expect(resolveLayout(r.manifest)).toEqual(DEFAULT_LAYOUT);
  });

  it("minimal manifest is valid; unknown keys are kept", () => {
    const r = parseManifest(JSON.stringify({ schemaVersion: 1, kind: "frameback.project", future: { x: 1 } }));
    expect(r.ok).toBe(true);
    if (r.ok) expect((r.manifest as Record<string, unknown>).future).toEqual({ x: 1 });
  });

  it("layout overrides merge on the defaults", () => {
    const r = parseManifest(JSON.stringify({ schemaVersion: 1, kind: "frameback.project", layout: { deliveries: "deliveries", previous: "deliveries/older" } }));
    // pre BL-090 manifests named the flat previous folder: the deliveries prefix is dropped (it is now per piece)
    expect(r.ok && resolveLayout(r.manifest)).toEqual({ ...DEFAULT_LAYOUT, deliveries: "deliveries", previous: "older" });
  });

  it("BL-090: previous is a folder inside each piece folder; a piece id or 'review' is refused", () => {
    expect(DEFAULT_LAYOUT.previous).toBe("anteriores");
    const old = parseManifest(JSON.stringify({ schemaVersion: 1, kind: "frameback.project", layout: { previous: "entregas/anteriores" } }));
    expect(old.ok && resolveLayout(old.manifest).previous).toBe("anteriores");
    for (const previous of ["reel", "yt-2-x", "review", "old/review"]) {
      const r = parseManifest(JSON.stringify({ schemaVersion: 1, kind: "frameback.project", layout: { previous } }));
      expect(r.ok, previous).toBe(false);
    }
    // `previous` is not compared with the project-level folders (it lives inside each piece folder)
    expect(parseManifest(JSON.stringify({ schemaVersion: 1, kind: "frameback.project", layout: { previous: "raw" } })).ok).toBe(true);
  });

  it("BL-090: pieceDirs, flatDirs and locateShowcaseDir", () => {
    expect(pieceDirs(DEFAULT_LAYOUT, "reel-1-hook")).toEqual({ deliveries: "entregas/reel-1-hook", previous: "entregas/reel-1-hook/anteriores", final: "final/reel-1-hook" });
    expect(flatDirs(DEFAULT_LAYOUT)).toEqual({ deliveries: "entregas", previous: "entregas/anteriores", final: "final" });
    expect(locateShowcaseDir("entregas/yt")).toEqual({ dir: "entregas/yt", area: "deliveries", piece: "yt" });
    expect(locateShowcaseDir("entregas/reel-2-consejo/anteriores")).toEqual({ dir: "entregas/reel-2-consejo/anteriores", area: "previous", piece: "reel-2-consejo" });
    expect(locateShowcaseDir("final/reel")).toEqual({ dir: "final/reel", area: "final", piece: "reel" });
    expect(locateShowcaseDir("entregas")).toEqual({ dir: "entregas", area: "deliveries", piece: null });
    expect(locateShowcaseDir("entregas/anteriores")).toEqual({ dir: "entregas/anteriores", area: "previous", piece: null });
    expect(locateShowcaseDir("final")).toEqual({ dir: "final", area: "final", piece: null });
    for (const d of ["entregas/muestras", "entregas/reel/otra", "entregas/reel/anteriores/x", "final/reel/anteriores", "final/muestras", "edit", "", "entregas/reel-2"])
      expect(locateShowcaseDir(d), d).toBeNull();
  });

  const invalid: [string, unknown, RegExp][] = [
    ["layout with ..", { layout: { raw: "../fuera" } }, /layout\.raw: .*no '\.\.'/],
    ["layout with nested ..", { layout: { final: "a/../../b" } }, /layout\.final: .*no '\.\.'/],
    ["absolute layout", { layout: { final: "/etc" } }, /layout\.final: .*no absolute/],
    ["windows absolute layout", { layout: { final: "C:\\x" } }, /layout\.final/],
    ["hidden layout", { layout: { final: ".frameback" } }, /layout\.final: .*hidden/],
    ["duplicate layout folder", { layout: { final: "entregas" } }, /used by more than one/],
    ["wrong kind", { kind: "other" }, /kind/],
    ["bad created", { created: "2026-02-30" }, /created: is not a real calendar date/],
    ["bad piece id", { pieces: [{ id: "reel-2" }] }, /pieces\.0\.id/],
    ["duplicate piece", { pieces: [{ id: "reel" }, { id: "reel" }] }, /duplicate piece id 'reel'/],
    ["bad finals artifact", { finals: { reel: { banner: { file: "final/x", from: "entregas/x", at: "2026-11-21T00:00:00Z" } } } }, /finals\.reel/],
    ["finals file escaping", { finals: { reel: { video: { file: "../x_final.mp4", from: "entregas/x", at: "2026-11-21T00:00:00Z" } } } }, /finals\.reel\.video\.file/],
  ];
  for (const [label, patch, re] of invalid) {
    it(`invalid: ${label}`, () => {
      const r = parseManifest(JSON.stringify({ schemaVersion: 1, kind: "frameback.project", ...(patch as object) }));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toMatch(re);
    });
  }

  it("rejects > 256 KB and broken JSON with a readable reason", () => {
    const big = JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: "x", pad: "a".repeat(MAX_MANIFEST_BYTES) });
    const r = parseManifest(big);
    expect(r.ok === false && r.reason).toMatch(/larger than 256 KB/);
    const j = parseManifest("{ not json");
    expect(j.ok === false && j.reason).toMatch(/not valid JSON/);
  });
});

// ------------------------------------------------------------------- naming --

describe("parseAssetName", () => {
  it("accepts the convention", () => {
    const v = parseAssetName("ia_entrevista-calle_reel_v07.mp4");
    expect(v.ok && v.asset).toMatchObject({ topic: "ia", situation: "entrevista-calle", piece: "reel", format: "reel", artifact: "video", variant: null, version: 7, final: false, ext: "mp4", base: "ia_entrevista-calle_reel", mediaKind: "video" });

    const c = parseAssetName("ia_entrevista-calle_reel-2-backstage_cover-9x16_b_v02.jpg");
    expect(c.ok && c.asset).toMatchObject({ piece: "reel-2-backstage", format: "reel", pieceNumber: 2, pieceSlug: "backstage", artifact: "cover-9x16", variant: "b", version: 2, base: "ia_entrevista-calle_reel-2-backstage_cover-9x16_b", mediaKind: "image" });

    expect(parseAssetName("ia_entrevista-calle_yt_thumb-16x9_v03.jpg")).toMatchObject({ ok: true, asset: { artifact: "thumb-16x9", version: 3 } });
    expect(parseAssetName("ia_entrevista-calle_reel_post_v02.md")).toMatchObject({ ok: true, asset: { artifact: "post", mediaKind: "text" } });
    expect(parseAssetName("ia_entrevista_reel_cover-9x16_final.jpg")).toMatchObject({ ok: true, asset: { final: true, variant: null } });
    expect(parseAssetName("ia_entrevista-calle_reel_final.mp4")).toMatchObject({ ok: true, asset: { final: true, version: null } });
    expect(parseAssetName("ia_x_feed_cover-4x5_v100.png")).toMatchObject({ ok: true, asset: { version: 100 } });
    expect(parseAssetName("ia_x_reel_a_v01.mp4")).toMatchObject({ ok: true, asset: { artifact: "video", variant: "a" } });
    expect(parseAssetName("marca-personal_charla-2026_reel-10-hook-largo_v01.mp4")).toMatchObject({ ok: true, asset: { pieceNumber: 10, pieceSlug: "hook-largo" } });
  });

  it("recognises sidecars", () => {
    expect(parseAssetName("ia_x_reel_v07.srt")).toMatchObject({ ok: true, asset: { sidecar: "srt", mediaKind: "subtitle" } });
    expect(parseAssetName("ia_x_reel_v07.timeline.json")).toMatchObject({ ok: true, asset: { sidecar: "timeline", ext: "timeline.json", stem: "ia_x_reel_v07" } });
    expect(parseAssetName("ia_x_reel_v07.script.json")).toMatchObject({ ok: true, asset: { sidecar: "script" } });
  });

  const rejects: [string, string, RegExp][] = [
    ["Ia_entrevista_reel_v07.mp4", "uppercase", /uppercase/],
    ["ia_entrevista_reel_v07.MP4", "uppercase", /uppercase/],
    ["ia_canción_reel_v07.mp4", "accent", /accents/],
    ["ia_cancio\u0301n_reel_v07.mp4", "accent", /accents/],
    ["ia_niño_reel_v07.mp4", "enye", /'ñ'/],
    ["ia_nin\u0303o_reel_v07.mp4", "enye", /'ñ'/],
    ["ia_entrevista_reel_v7.mp4", "bad_version", /two digits.*v07/],
    ["ia_entrevista_story_v07.mp4", "unknown_format", /unknown format 'story'/],
    ["ia_entrevista_reel-2_v01.mp4", "piece_needs_slug", /needs a slug.*reel-2-backstage/],
    ["ia_entrevista_reel-backstage_v01.mp4", "bad_piece", /reel-<N>-<slug>/],
    ["ia_entrevista_reel-0-x_v01.mp4", "bad_piece", /bad piece/],
    ["ia_entrevista_reel_banner_v01.jpg", "unknown_artifact", /unknown artifact 'banner'/],
    ["ia_entrevista_reel_b_cover-9x16_v01.jpg", "unknown_artifact", /before the variant/],
    ["ia_entrevista_reel_a_b_v01.jpg", "bad_variant", /only one variant/],
    ["ia_entrevista_reel_cover-9x16_a_b_c.jpg", "too_many_parts", /too many/],
    ["ia_entrevista_reel_cover-9x16_b_final.jpg", "variant_on_final", /drops the variant letter/],
    ["ia_entrevista_reel_b_final.mp4", "variant_on_final", /_final/],
    ["ia_reel_v01.mp4", "too_few_parts", /expected <topic>/],
    ["ia_entrevista_reel_v01", "no_extension", /extension/],
    ["ia_entrevista calle_reel_v01.mp4", "invalid_char", /space/],
    ["ia_entrevista--calle_reel_v01.mp4", "bad_part", /single '-'/],
    ["ia_entrevista_reel_version.mp4", "bad_version", /vNN/],
    ["Video Final.mp4", "uppercase", /uppercase/],
    ["", "empty", /empty/],
  ];
  for (const [name, code, re] of rejects) {
    it(`rejects ${JSON.stringify(name)} (${code})`, () => {
      const r = parseAssetName(name);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.code).toBe(code);
        expect(r.reason).toMatch(re);
      }
    });
  }

  it("the normative regex agrees with the parser", () => {
    const names = [
      "ia_entrevista-calle_reel_v07.mp4",
      "ia_entrevista-calle_reel-2-backstage_cover-9x16_b_v02.jpg",
      "ia_x_reel_v07.timeline.json",
      ...rejects.map(([n]) => n),
    ];
    for (const n of names) expect(ASSET_NAME_RE.test(n), n).toBe(parseAssetName(n).ok);
  });

  it("validates project folder names", () => {
    expect(parseProjectFolderName("2026-11-20_ia_entrevista-calle")).toEqual({ ok: true, date: "2026-11-20", topic: "ia", situation: "entrevista-calle" });
    expect(parseProjectFolderName("2026-02-30_ia_x").ok).toBe(false);
    expect(parseProjectFolderName("ia_x").ok).toBe(false);
    expect(parseProjectFolderName("2026-11-20_IA_x")).toMatchObject({ ok: false, reason: expect.stringMatching(/uppercase/) });
  });
});

// ------------------------------------------------------------------ classify --

describe("classify", () => {
  const cases: [string, AssetClass][] = [
    ["entregas/ia_entrevista-calle_reel_v07.mp4", "current"],
    ["entregas/ia_entrevista-calle_reel_v07.srt", "current"],
    ["entregas/ia_entrevista-calle_reel-2-backstage_cover-9x16_a_v02.jpg", "current"],
    ["entregas/ia_entrevista-calle_reel_post_v02.md", "current"],
    ["entregas/Video Final.mp4", "unclassified"],
    ["entregas/ia_entrevista-calle_reel-2_v01.mp4", "unclassified"],
    ["entregas/ia_entrevista-calle_reel_final.mp4", "unclassified"],
    ["entregas/extra/ia_entrevista-calle_reel_v01.mp4", "unclassified"],
    ["entregas/anteriores/ia_entrevista-calle_reel_v06.mp4", "previous"],
    ["entregas/anteriores/reel_v1.mp4", "unclassified"],
    ["final/ia_entrevista-calle_reel_final.mp4", "final"],
    ["final/ia_entrevista-calle_reel_v07.mp4", "unclassified"],
    ["final/notes.txt", "unclassified"],
    ["final/.previous/2026-11-21T18-00-00Z/ia_entrevista-calle_reel_final.mp4", "hidden"],
    ["entregas/ia_entrevista-calle_reel_v07.timeline.json", "hidden"],
    ["entregas/ia_entrevista-calle_reel_v07.script.json", "hidden"],
    ["entregas/review/ia_entrevista-calle_reel_v07/review.json", "hidden"],
    ["entregas/review", "hidden"],
    ["raw/.clip-0003.mov.u-1a2b.part", "hidden"],
    ["raw/clip.mov.part", "hidden"],
    [".frameback/project.log.ndjson", "hidden"],
    [".DS_Store", "hidden"],
    ["edit/gbo_render.py", "workshop"],
    ["edit/ia_entrevista-calle_reel_v03.mp4", "workshop"],
    ["edit/review/reel_v2/review.json", "hidden"],
    ["raw/IMG_0042.HEIC", "raw"],
    ["contexto/2026-11-20_101500_nota.md", "context"],
    ["brief.md", "other"],
    ["proyecto.json", "other"],
    ["RAW/cam-a-001.mp4", "other"],
  ];
  for (const [rel, cls] of cases) {
    it(`${rel} → ${cls}`, () => expect(classify(rel).class).toBe(cls));
  }

  it("gives a reason for unclassified and the parsed name for classified", () => {
    expect(classify("entregas/Video Final.mp4").reason).toMatch(/uppercase/);
    expect(classify("entregas/ia_entrevista-calle_reel-2_v01.mp4").reason).toMatch(/needs a slug/);
    expect(classify("entregas/ia_entrevista-calle_reel_v07.mp4").asset?.version).toBe(7);
  });

  it("follows a custom layout and the legacy RAW/", () => {
    const layout: ProjectLayout = { ...DEFAULT_LAYOUT, deliveries: "deliveries", previous: "older", workshop: "work" };
    expect(classify("deliveries/ia_taller-mixto_feed_v01.mp4", { layout }).class).toBe("current");
    expect(classify("deliveries/older/ia_taller-mixto_feed_v00.mp4", { layout }).class).toBe("previous");
    expect(classify("deliveries/feed/ia_taller-mixto_feed_v01.mp4", { layout }).class).toBe("current");
    expect(classify("deliveries/feed/older/ia_taller-mixto_feed_v00.mp4", { layout }).class).toBe("previous");
    expect(classify("deliveries/taller_v3.mp4", { layout }).class).toBe("unclassified");
    expect(classify("work/old_cut_v2.mp4", { layout }).class).toBe("workshop");
    expect(classify("entregas/ia_taller-mixto_feed_v09.mp4", { layout }).class).toBe("other");
    expect(classify("RAW/cam-a-001.mp4", { template: "none" }).class).toBe("raw");
  });
});

// --------------------------------------------------------------- safeResolve --

describe("safeResolve", () => {
  let tmp: string;
  let root: string;
  beforeAll(() => {
    tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "fb-safe-")));
    root = path.join(tmp, "root");
    cpSync(FIXTURE, root, { recursive: true });
    mkdirSync(path.join(tmp, "outside"));
    writeFileSync(path.join(tmp, "outside", "secret.txt"), "x");
    // symlinks: one leaving the root (file and dir), one staying inside
    symlinkSync(path.join(tmp, "outside", "secret.txt"), path.join(root, TEMPLATE, "raw", "escape.txt"));
    symlinkSync(path.join(tmp, "outside"), path.join(root, TEMPLATE, "raw", "escape-dir"));
    symlinkSync(path.join(root, TEMPLATE, "brief.md"), path.join(root, TEMPLATE, "raw", "inside.md"));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it("resolves a normal path and the root itself", async () => {
    const r = await safeResolve(root, `${TEMPLATE}/brief.md`);
    expect(r).toEqual({ ok: true, abs: path.join(root, TEMPLATE, "brief.md"), rel: `${TEMPLATE}/brief.md` });
    expect(await safeResolve(root, "")).toMatchObject({ ok: true, abs: root });
  });

  const lexical: [string, string][] = [
    ["/etc/passwd", "absolute"],
    ["C:/x", "absolute"],
    ["~/x", "absolute"],
    ["../x", "traversal"],
    [`${TEMPLATE}/../../..`, "traversal"],
    ["%2e%2e/x", "encoded"],
    ["%252e%252e/x", "encoded"],
    ["a%2f..%2fb/x", "encoded"],
    ["a%5c..", "encoded"],
    ["a\u0000b", "nul"],
    ["a\\..\\b", "backslash"],
    ["a//b", "empty_segment"],
    ["./a", "empty_segment"],
    ["a/", "empty_segment"],
  ];
  for (const [rel, code] of lexical) {
    it(`rejects ${JSON.stringify(rel)} (${code})`, async () => {
      const r = await safeResolve(root, rel);
      expect(r).toMatchObject({ ok: false, code, status: 400 });
      expect(checkRelPath(rel).ok).toBe(false);
    });
  }

  it("rejects symlinks that leave the root (403) and allows those that stay inside", async () => {
    expect(await safeResolve(root, `${TEMPLATE}/raw/escape.txt`)).toMatchObject({ ok: false, code: "outside_root", status: 403 });
    expect(await safeResolve(root, `${TEMPLATE}/raw/escape-dir/secret.txt`)).toMatchObject({ ok: false, code: "outside_root", status: 403 });
    expect(await safeResolve(root, `${TEMPLATE}/raw/escape-dir/new.txt`, { mustExist: false })).toMatchObject({ ok: false, code: "outside_root" });
    expect(await safeResolve(root, `${TEMPLATE}/raw/inside.md`)).toMatchObject({ ok: true, abs: path.join(root, TEMPLATE, "brief.md") });
  });

  it("confines to a project when the project is the root", async () => {
    const project = path.join(root, TEMPLATE);
    expect(await safeResolve(project, "raw/inside.md")).toMatchObject({ ok: true });
    symlinkSync(path.join(root, "notas"), path.join(project, "contexto", "to-other"));
    expect(await safeResolve(project, "contexto/to-other/ideas.md")).toMatchObject({ ok: false, code: "outside_root" });
  });

  it("missing targets: 404, or the parent is checked for writes", async () => {
    expect(await safeResolve(root, `${TEMPLATE}/raw/nope.mov`)).toMatchObject({ ok: false, code: "not_found", status: 404 });
    expect(await safeResolve(root, `${TEMPLATE}/raw/new/deep.mov`, { mustExist: false })).toMatchObject({ ok: true, abs: path.join(root, TEMPLATE, "raw/new/deep.mov") });
  });

  it("never leaks absolute paths in reasons", async () => {
    for (const rel of ["../x", `${TEMPLATE}/raw/escape.txt`, "nope"]) {
      const r = await safeResolve(root, rel);
      if (!r.ok) expect(r.reason).not.toContain(tmp);
    }
  });
});

// ------------------------------------------------------------------ discover --

describe("discover (real fs, fixture root)", () => {
  let tmp: string;
  let root: string;
  beforeAll(() => {
    tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "fb-disc-")));
    root = path.join(tmp, "root");
    cpSync(FIXTURE, root, { recursive: true });
    // things git cannot carry: ignored and dot dirs, symlinks
    const manifest = '{"schemaVersion":1,"kind":"frameback.project"}';
    mkdirSync(path.join(root, "node_modules/pkg/2026-01-01_ia_dep"), { recursive: true });
    writeFileSync(path.join(root, "node_modules/pkg/2026-01-01_ia_dep/proyecto.json"), manifest);
    mkdirSync(path.join(root, ".git/2026-01-01_ia_oculto"), { recursive: true });
    writeFileSync(path.join(root, ".git/2026-01-01_ia_oculto/proyecto.json"), manifest);
    mkdirSync(path.join(tmp, "outside/2026-01-01_ia_fuera"), { recursive: true });
    writeFileSync(path.join(tmp, "outside/2026-01-01_ia_fuera/proyecto.json"), manifest);
    symlinkSync(path.join(tmp, "outside"), path.join(root, "link-out"));
    symlinkSync(root, path.join(root, "notas", "loop"));
    mkdirSync(path.join(root, "2026-09-17_ia_gigante"));
    writeFileSync(path.join(root, "2026-09-17_ia_gigante/proyecto.json"), JSON.stringify({ schemaVersion: 1, kind: "frameback.project", pad: "a".repeat(MAX_MANIFEST_BYTES + 10) }));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it("finds template, alias, legacy and invalid projects; nothing nested, hidden, ignored, too deep or behind symlinks", async () => {
    const r = await discover(root);
    expect(r.truncated).toBe(false);
    expect(r.rootError).toBeNull();
    const byPath = Object.fromEntries(r.projects.map((p) => [p.path, p]));
    expect(Object.keys(byPath)).toEqual([
      "2026-09-15_ia_manifiesto-roto",
      "2026-09-16_ia_no-json",
      "2026-09-17_ia_gigante",
      "2026-10-03_marca-personal_charla",
      "a/b/c/d/2026-01-01_ia_profundo",
      "clientes/2026-11-01_ia_taller-mixto",
      "clientes/2026-11-20_ia_entrevista-calle",
    ]);
    expect(byPath[TEMPLATE]).toMatchObject({ template: "v1", manifestFile: "proyecto.json", name: "ia_entrevista-calle", manifestError: null, depth: 2 });
    expect(byPath[TEMPLATE].activityMs).toEqual(expect.any(Number));
    expect(byPath["clientes/2026-11-01_ia_taller-mixto"]).toMatchObject({ template: "v1", manifestFile: "frameback.project.json", name: "2026-11-01_ia_taller-mixto" });
    expect(byPath["clientes/2026-11-01_ia_taller-mixto"].layout.deliveries).toBe("deliveries");
    expect(byPath["2026-10-03_marca-personal_charla"]).toMatchObject({ template: "none", manifestFile: null, manifest: null, manifestError: null });
    expect(byPath["2026-09-15_ia_manifiesto-roto"]).toMatchObject({ template: "none", manifestFile: "proyecto.json", manifestError: expect.stringMatching(/layout\.raw/) });
    expect(byPath["2026-09-16_ia_no-json"].manifestError).toMatch(/not valid JSON/);
    expect(byPath["2026-09-17_ia_gigante"].manifestError).toMatch(/larger than 256 KB/);
    expect(byPath["a/b/c/d/2026-01-01_ia_profundo"].depth).toBe(5);
    for (const p of r.projects) expect(path.isAbsolute(p.path)).toBe(false);
  });

  it("reports an inaccessible root without throwing", async () => {
    const r = await discover(path.join(tmp, "missing"));
    expect(r.rootError).toMatch(/not accessible \(ENOENT\)/);
    expect(r.rootError).not.toContain(tmp);
    expect(r.projects).toEqual([]);
  });
});

/** In-memory fs: a tree of objects (dirs), strings (files) and `{ symlink: true }`. */
type Node = string | { symlink: true } | { [name: string]: Node };
function memFs(tree: Record<string, Node>, counter = { readdir: 0 }): DiscoverFs & { counter: { readdir: number } } {
  const get = (p: string): Node | undefined => {
    const segs = p.split("/").filter(Boolean);
    let cur: Node = tree;
    for (const s of segs) {
      if (typeof cur === "string" || "symlink" in cur) return undefined;
      cur = (cur as Record<string, Node>)[s];
      if (cur === undefined) return undefined;
    }
    return cur;
  };
  const enoent = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  return {
    counter,
    async readdir(dir) {
      counter.readdir++;
      const n = get(dir);
      if (n === undefined || typeof n === "string" || "symlink" in n) throw enoent();
      return Object.entries(n as Record<string, Node>).map(([name, v]): DirEntryLike => ({
        name,
        isDirectory: () => typeof v === "object" && !("symlink" in v),
        isFile: () => typeof v === "string",
        isSymbolicLink: () => typeof v === "object" && "symlink" in v,
      }));
    },
    async lstat(p) {
      const n = get(p);
      if (n === undefined) throw enoent();
      return { size: typeof n === "string" ? Buffer.byteLength(n) : 0, mtimeMs: 1000 };
    },
    async readFile(p) {
      const n = get(p);
      if (typeof n !== "string") throw enoent();
      return n;
    },
  };
}

describe("discover (injected fs)", () => {
  const M = '{"schemaVersion":1,"kind":"frameback.project"}';

  it("respects depth 5 exactly", async () => {
    const fs = memFs({ r: { l1: { l2: { l3: { l4: { p5: { "proyecto.json": M }, l5: { p6: { "proyecto.json": M } } } } } } } });
    const res = await discover("/r", { fs });
    expect(res.projects.map((p) => p.path)).toEqual(["l1/l2/l3/l4/p5"]);
    const shallow = await discover("/r", { fs, maxDepth: 4 });
    expect(shallow.projects).toEqual([]);
  });

  it("does not descend into projects, symlinks, dot-dirs or node_modules", async () => {
    const fs = memFs({
      r: {
        p: { "proyecto.json": M, sub: { inner: { "proyecto.json": M } } },
        legacy: { "guion.md": "", edit: {}, deep: { x: { "proyecto.json": M } } },
        link: { symlink: true },
        ".hidden": { q: { "proyecto.json": M } },
        node_modules: { q: { "proyecto.json": M } },
        briefonly: { "brief.md": "" },
        rawonly: { raw: {} },
        rawlink: { "brief.md": "", raw: { symlink: true } },
      },
    });
    const res = await discover("/r", { fs });
    expect(res.projects.map((p) => [p.path, p.template])).toEqual([
      ["legacy", "none"],
      ["p", "v1"],
    ]);
    // r, p, legacy, briefonly, rawonly, rawlink, rawonly/raw — never p/sub, legacy/deep, link, .hidden, node_modules
    expect(res.dirsVisited).toBe(7);
  });

  it("detects legacy projects with brief.md|guion.md + raw/|RAW/|edit/", async () => {
    const fs = memFs({ r: { a: { "brief.md": "", RAW: {} }, b: { "guion.md": "", raw: {} }, c: { "brief.md": "", edit: {} }, d: { "notes.md": "", edit: {} } } });
    const res = await discover("/r", { fs });
    expect(res.projects.map((p) => p.path)).toEqual(["a", "b", "c"]);
    expect(res.projects.every((p) => p.template === "none" && p.manifestFile === null)).toBe(true);
  });

  it("detects legacy projects without brief: raw|RAW + edit, or edit/review (BL-085)", async () => {
    const fs = memFs({
      r: {
        Mis: { Frameback: { HelloWorld: { edit: { review: { x: {} } }, raw: {}, "notes.md": "" } } },
        Nov19: { "brief.md": "", raw: {}, edit: {} },
        upper: { RAW: {}, edit: {} },
        onlyreview: { edit: { review: {} } },
        coderepo: { raw: {}, src: {}, "package.json": "" },
        coderepo2: { RAW: {}, docs: {} },
        editonly: { edit: { other: {} } },
        nested: { raw: {}, edit: {}, inner: { raw: {}, edit: {}, "brief.md": "" } },
      },
    });
    const res = await discover("/r", { fs });
    expect(res.projects.map((p) => p.path)).toEqual(["Mis/Frameback/HelloWorld", "Nov19", "nested", "onlyreview", "upper"]);
    expect(res.projects.every((p) => p.template === "none" && p.manifestFile === null)).toBe(true);
  });

  it("does not descend into git repositories (.git dir or file) unless they have a manifest", async () => {
    const fs = memFs({
      r: {
        repo: { ".git": {}, "brief.md": "", raw: {}, edit: {}, examples: { demo: { "brief.md": "", raw: {} , edit: {} } } },
        wt: { ".git": "gitdir: /x", raw: {}, edit: {}, sub: { "proyecto.json": M } },
        managed: { ".git": {}, "proyecto.json": M, sub: { "proyecto.json": M } },
        plain: { "brief.md": "", raw: {} },
      },
    });
    const res = await discover("/r", { fs });
    expect(res.projects.map((p) => p.path)).toEqual(["managed", "plain"]);
  });

  it("prefers proyecto.json over the alias", async () => {
    const fs = memFs({ r: { p: { "proyecto.json": '{"schemaVersion":1,"kind":"frameback.project","name":"main"}', "frameback.project.json": '{"schemaVersion":1,"kind":"frameback.project","name":"alias"}' } } });
    const res = await discover("/r", { fs });
    expect(res.projects[0]).toMatchObject({ name: "main", manifestFile: "proyecto.json" });
  });

  it("marks truncated when the directory budget runs out", async () => {
    const wide: Record<string, Node> = {};
    for (let i = 0; i < 50; i++) wide[`d${String(i).padStart(2, "0")}`] = { x: {} };
    const fs = memFs({ r: wide });
    const res = await discover("/r", { fs, maxDirs: 20 });
    expect(res.truncated).toBe(true);
    expect(res.dirsVisited).toBe(20);
    expect(fs.counter.readdir).toBeLessThanOrEqual(20);
  });

  it("marks truncated when the time budget runs out", async () => {
    let t = 0;
    const fs = memFs({ r: { a: {}, b: {}, c: {}, d: {} } });
    const res = await discover("/r", { fs, maxMs: 2000, now: () => (t += 900) });
    expect(res.truncated).toBe(true);
    expect(res.dirsVisited).toBeLessThan(5);
  });

  it("skips unreadable sub-directories and keeps going", async () => {
    const base = memFs({ r: { bad: {}, good: { "proyecto.json": M } } });
    const fs: DiscoverFs = {
      ...base,
      readdir: async (d) => {
        if (d.endsWith("bad")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        return base.readdir(d);
      },
    };
    const res = await discover("/r", { fs });
    expect(res.projects.map((p) => p.path)).toEqual(["good"]);
    expect(res.skipped).toEqual([{ path: "bad", code: "EACCES" }]);
  });
});

describe("PROTOCOL §9 stays in sync", () => {
  it("documents the exact ASSET_NAME_RE", () => {
    const doc = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../docs/PROTOCOL.md"), "utf8");
    const line = doc.split("\n").find((l) => l.startsWith("^(?<topic>P)"));
    expect(line).toBeDefined();
    const P = "[a-z0-9]+(?:-[a-z0-9]+)*";
    expect(line!.replaceAll("P)", `${P})`).replace("-P)?", `-${P})?`)).toBe(ASSET_NAME_RE.source);
  });
});

describe("classify — piece folders (BL-090)", () => {
  const cases: [string, AssetClass, RegExp?][] = [
    ["entregas/reel-1-hook/ia_charla_reel-1-hook_v02.mp4", "current"],
    ["entregas/reel-1-hook/ia_charla_reel-1-hook_cover-9x16_b_v01.jpg", "current"],
    ["entregas/yt/ia_charla_yt_thumb-16x9_v03.jpg", "current"],
    ["entregas/yt/ia_charla_yt_post_v01.md", "current"],
    ["entregas/reel-1-hook/anteriores/ia_charla_reel-1-hook_v01.mp4", "previous"],
    ["final/reel-1-hook/ia_charla_reel-1-hook_final.mp4", "final"],
    ["final/yt/ia_charla_yt_thumb-16x9_final.jpg", "final"],
    ["entregas/reel-1-hook", "other"],
    ["entregas/reel-1-hook/anteriores", "other"],
    ["final/yt", "other"],
    ["entregas/reel-1-hook/ia_charla_reel-2-consejo_v01.mp4", "unclassified", /belongs in entregas\/reel-2-consejo\//],
    ["entregas/reel-1-hook/anteriores/ia_charla_yt_v01.mp4", "unclassified", /belongs in entregas\/yt\/anteriores\//],
    ["final/reel/ia_charla_yt_final.mp4", "unclassified", /belongs in final\/yt\//],
    ["entregas/reel/ia_charla_reel_final.mp4", "unclassified", /final folder/],
    ["final/reel/ia_charla_reel_v03.mp4", "unclassified", /only '_final'/],
    ["entregas/muestras/01_graficos.mp4", "unclassified", /'muestras' is not a piece folder/],
    ["entregas/muestras", "unclassified"],
    ["entregas/reel/otra/ia_charla_reel_v01.mp4", "unclassified", /not directly inside entregas\/reel\//],
    ["final/reel/sub/ia_charla_reel_final.mp4", "unclassified", /not directly inside final\/reel\//],
    ["entregas/reel/reel_v6.mp4", "unclassified"],
    ["entregas/reel/review/reel_v6/review.json", "hidden"],
    ["entregas/reel/anteriores/review/ia_charla_reel_v01/events.ndjson", "hidden"],
    ["final/reel/.previous/2026-11-22T10-00-00.000Z/ia_charla_reel_final.mp4", "hidden"],
    ["entregas/reel/ia_charla_reel_v02.timeline.json", "hidden"],
    // C3: the flat layout of the pre BL-090 template is still read (legacy of the template)
    ["entregas/ia_charla_reel_v02.mp4", "current"],
    ["entregas/anteriores/ia_charla_reel_v01.mp4", "previous"],
    ["final/ia_charla_reel_final.mp4", "final"],
  ];
  for (const [rel, cls, reason] of cases) {
    it(`${rel} → ${cls}`, () => {
      const c = classify(rel);
      expect(c.class).toBe(cls);
      if (reason) expect(c.reason).toMatch(reason);
    });
  }
  it("tells which showcase folder a file sits in", () => {
    expect(classify("entregas/reel-1-hook/anteriores/ia_charla_reel-1-hook_v01.mp4").showcase).toEqual({ dir: "entregas/reel-1-hook/anteriores", area: "previous", piece: "reel-1-hook" });
    expect(classify("entregas/ia_charla_reel_v02.mp4").showcase).toEqual({ dir: "entregas", area: "deliveries", piece: null });
  });
  it("reviewable: conventional versions in piece folders; adopted legacy names too; never final/", () => {
    const v1 = { layout: { ...DEFAULT_LAYOUT }, template: "v1" as const };
    for (const f of ["entregas/yt/ia_charla_yt_v03.mp4", "entregas/reel-1-hook/anteriores/ia_charla_reel-1-hook_v01.mp4", "entregas/reel/reel_v9.mp4", "entregas/reel/anteriores/reel_v1.mp4"])
      expect(isReviewableVideo(f, v1), f).toBe(true);
    for (const f of ["final/reel/ia_charla_reel_final.mp4", "final/reel/reel_v9.mp4", "entregas/reel/Corte.mp4", "entregas/muestras/reel_v1.mp4", "entregas/reel/ia_charla_yt_v01.mp4", "entregas/reel/otra/reel_v1.mp4", "entregas/reel/reel_v9.srt"])
      expect(isReviewableVideo(f, v1), f).toBe(false);
    const legacy = { layout: { ...DEFAULT_LAYOUT }, template: "none" as const };
    expect(isReviewableVideo("entregas/reel/Corte final.mp4", legacy)).toBe(true);
    expect(isReviewableVideo("entregas/muestras/a.mp4", legacy)).toBe(false);
  });
});

describe("listShowcaseDirs (BL-090)", () => {
  let tmp: string;
  beforeAll(() => {
    tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "fb-showcase-")));
    for (const d of ["entregas/yt", "entregas/reel-1-hook/anteriores", "entregas/muestras", "final/reel-1-hook", "final/notas"]) mkdirSync(path.join(tmp, d), { recursive: true });
    mkdirSync(path.join(tmp, "outside"));
    symlinkSync(path.join(tmp, "outside"), path.join(tmp, "entregas", "reel-2-x"));
  });
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  it("lists flat + existing piece folders (no symlinks, no non-piece folders)", async () => {
    const dirs = await listShowcaseDirs(tmp, DEFAULT_LAYOUT);
    expect(dirs.map((d) => `${d.area}:${d.piece ?? "-"}:${d.dir}`)).toEqual([
      "deliveries:-:entregas",
      "previous:-:entregas/anteriores",
      "previous:reel-1-hook:entregas/reel-1-hook/anteriores",
      "deliveries:reel-1-hook:entregas/reel-1-hook",
      "deliveries:yt:entregas/yt",
      "previous:yt:entregas/yt/anteriores",
      "final:-:final",
      "final:reel-1-hook:final/reel-1-hook",
    ].sort((a, b) => (a.split(":")[2] < b.split(":")[2] ? -1 : 1)));
  });
});

describe("isReviewableVideo (BL-086)", () => {
  const legacy = { layout: { ...DEFAULT_LAYOUT }, template: "none" as const };
  const v1 = { layout: { ...DEFAULT_LAYOUT }, template: "v1" as const };
  it("legacy: free-named videos directly in the root, edit/ or the deliveries", () => {
    for (const f of ["edit/reel_v6.mp4", "edit/preview_madre_v3.MOV", "Video final.mp4", "edit/reel_v6_voz.mp4", "entregas/Corte final.mp4", "entregas/anteriores/viejo.webm", "edit/ia_x_reel_v01.mp4"])
      expect(isReviewableVideo(f, legacy), f).toBe(true);
  });
  it("legacy: never raw, context, final, review/, dot-files, sub-folders, sidecars or non-videos", () => {
    for (const f of ["raw/a.mp4", "RAW/a.mp4", "contexto/a.mp4", "final/a.mp4", "edit/review/a.mp4", "edit/review/x/a.mp4", "review/a.mp4", "edit/.a.mp4", ".a.mp4", "edit/_reemplazados/reel_v0.mp4", "edit/work_preview/seg_1.mp4", "edit/a.srt", "edit/a.timeline.json", "edit/a.script.json", "edit/a.wav", "edit/a.mp4.part", "edit/a", "", "edit", "../x/a.mp4", "edit/../raw/a.mp4", "/abs/a.mp4", "edit\\a.mp4", "edit/%2e%2e/a.mp4", "entregas/ia_x_reel_final.mp4"])
      expect(isReviewableVideo(f, legacy), f).toBe(false);
  });
  it("template: only current or previous versions by name", () => {
    expect(isReviewableVideo("entregas/ia_x_reel_v01.mp4", v1)).toBe(true);
    expect(isReviewableVideo("entregas/anteriores/ia_x_reel_v00.mp4", v1)).toBe(true);
    for (const f of ["edit/reel_v6.mp4", "Video final.mp4", "entregas/Video Final.mp4", "final/ia_x_reel_final.mp4", "entregas/ia_x_reel_v01.srt", "entregas/ia_x_reel_cover-9x16_v01.jpg"])
      expect(isReviewableVideo(f, v1), f).toBe(false);
  });
  it("legacyVersionOf", () => {
    expect(legacyVersionOf("reel_v6.mp4")).toBe(6);
    expect(legacyVersionOf("preview_madre_v3.mp4")).toBe(3);
    expect(legacyVersionOf("corte v12.mov")).toBe(12);
    expect(legacyVersionOf("reel_v6_voz.mp4")).toBeNull();
    expect(legacyVersionOf("Video final.mp4")).toBeNull();
  });
});
