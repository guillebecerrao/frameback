#!/usr/bin/env node
/**
 * Generates a synthetic projects root (EP-006) to try `frameback serve --root` without real projects or personal data.
 * Copies the test fixture tree (src/core/__fixtures__/projects/root) and, when ffmpeg is available, replaces the empty
 * video/image placeholders with tiny synthetic media (test patterns) so they preview and play.
 *
 *   examples/projects-demo/
 *     clientes/2026-11-20_ia_entrevista-calle/   template v1 with the flat pre-piece layout (still read, BL-090): proyecto.json, raw/, contexto/, entregas/ (+ anteriores/),
 *                                                final/, edit/; includes unclassified names ("Video Final.mp4", reel-2)
 *     clientes/2026-11-01_ia_taller-mixto/       manifest alias frameback.project.json, custom layout + stray entregas/
 *     2026-10-03_marca-personal_charla/          legacy: brief.md + RAW/ + a chaotic edit/ pool (no manifest)
 *     2026-09-15_ia_manifiesto-roto/, 2026-09-16_ia_no-json/   invalid manifests
 *     a/b/c/d/…                                  depth 5 (found) and depth 6 (not found)
 *
 * Usage: node examples/make-projects-demo.mjs [--out examples/projects-demo] [--force] [--no-media]
 * Then:  frameback serve --root examples/projects-demo   (N2)
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const OUT = path.resolve(args.includes("--out") ? args[args.indexOf("--out") + 1] : path.join(here, "projects-demo"));
const FORCE = args.includes("--force");
const MEDIA = !args.includes("--no-media");
const FFMPEG = process.env.FFMPEG || "ffmpeg";
const SRC = path.join(here, "..", "src", "core", "__fixtures__", "projects", "root");

if (existsSync(OUT)) {
  if (!FORCE) {
    console.log(`${path.relative(process.cwd(), OUT) || OUT} already exists (use --force to regenerate)`);
    process.exit(0);
  }
  rmSync(OUT, { recursive: true, force: true });
}
cpSync(SRC, OUT, { recursive: true });

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

const hasFfmpeg = MEDIA && spawnSync(FFMPEG, ["-version"], { stdio: "ignore" }).status === 0;
let made = 0;
if (hasFfmpeg) {
  const colors = ["0x2d6cdf", "0xdf6c2d", "0x2ddf8f", "0x8f2ddf", "0xdfd12d"];
  for (const f of walk(OUT)) {
    if (statSync(f).size > 0 || path.basename(f).startsWith(".")) continue;
    const ext = path.extname(f).toLowerCase();
    const vertical = /_(reel|cover-9x16)/.test(f) || !/_(yt|thumb-16x9)/.test(f);
    const size = vertical ? "360x640" : "640x360";
    const color = colors[made % colors.length];
    let ff = null;
    if (ext === ".mp4" || ext === ".mov") {
      ff = ["-f", "lavfi", "-i", `testsrc2=size=${size}:rate=25:duration=2`, "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
        "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", f];
    } else if (ext === ".jpg" || ext === ".png") {
      const s = /cover-4x5/.test(f) ? "480x600" : /thumb-16x9/.test(f) ? "640x360" : "360x640";
      ff = ["-f", "lavfi", "-i", `color=c=${color}:size=${s}`, "-frames:v", "1", f];
    } else if (ext === ".wav") {
      ff = ["-f", "lavfi", "-i", "sine=frequency=330:duration=1", f];
    }
    if (!ff) continue;
    const r = spawnSync(FFMPEG, ["-y", "-loglevel", "error", ...ff], { stdio: "inherit" });
    if (r.status === 0) made++;
  }
}

console.log(`projects demo root: ${path.relative(process.cwd(), OUT) || OUT}`);
console.log(hasFfmpeg ? `  ${made} synthetic media files generated with ffmpeg` : "  media files are empty placeholders (ffmpeg not found or --no-media)");
console.log("  synthetic content only: invented names, no personal data");
