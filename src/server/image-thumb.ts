/**
 * BL-136: a small JPEG of a cover or thumbnail, so a list of 25 pieces does not send 25 originals of several MB to a
 * phone. `GET /media/project/thumb?path=&file=`: only images of the showcase (deliveries, previous rounds, finals).
 *
 * The bytes go to ffmpeg through stdin, read from a handle checked like every other project file (no symlink, still
 * inside the project, magic bytes, <= 40 MB): ffmpeg never opens a path. Cached with the other thumbnails
 * (`<FRAMEBACK_HOME>/cache/thumbs`) by file identity. `size` is 240 (default) or 480 px, for large rows on dense screens.
 *
 * BL-139: for a video that can be reviewed, one frame of it (a keyframe near the second 2): what a piece without a cover
 * shows. ffmpeg opens that path itself, as the filmstrip does (multicam.ts), after the same checks. 404 without ffmpeg: the list shows a placeholder, never the original.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants as fsc, promises as fsp } from "node:fs";
import path from "node:path";
import type { Express } from "express";
import { MAX_ASSET_IMAGE_BYTES, checkRelPath, childEnv, classify, findBinary, imageTypeOfExt, isReviewableVideo, safeResolve, sniffImage } from "../core/index.js";
import { can } from "./capabilities.js";
import { openedInside } from "./files.js";
import { limiter } from "./multicam.js";
import { principalOf, resolveProject, sendError, type ProjectIndex } from "./projects.js";

/** The picture fits in a square of one of these sizes: the list shows it 30 to 160 CSS px tall, on screens up to 3x. */
const SIZES = [240, 480] as const;

/** past the cover some videos carry as their first frames */
const FRAME_AT = 2;

/** `image`: a still, through stdin. `video`: the keyframe at or before `at` seconds; only that one is decoded. */
function shrink(ffmpeg: string, from: { image: Buffer } | { video: string; at: number }, max: number): Promise<Buffer | null> {
  const input = "image" in from ? ["-i", "pipe:0"] : ["-skip_frame", "nokey", "-noaccurate_seek", "-ss", String(from.at), "-i", from.video];
  const args = ["-v", "error", "-nostdin", "-threads", "1", ...input, "-frames:v", "1", "-vf", `scale='min(${max},iw)':'min(${max},ih)':force_original_aspect_ratio=decrease`, "-q:v", "5", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"];
  return new Promise((resolve) => {
    const child = execFile(ffmpeg, args, { encoding: "buffer", maxBuffer: 2 << 20, timeout: 20_000, env: childEnv() }, (err, out) => resolve(!err && out[0] === 0xff && out[1] === 0xd8 ? out : null));
    child.stdin?.on("error", () => {}); // ffmpeg may stop reading early
    child.stdin?.end("image" in from ? from.image : undefined);
  });
}

export function mountImageThumbRoute(app: Express, opts: { index: ProjectIndex | null; cacheDir: string }): void {
  const run = limiter(2);
  const making = new Map<string, Promise<Buffer | null>>();

  app.get("/media/project/thumb", (req, res, next) => {
    void (async () => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (!can(principalOf(req, res), "files.read")) return sendError(res, 403, "forbidden", "not available for this access");
      const found = await resolveProject(opts.index, res, req.query.path);
      if (!found) return;
      const lex = checkRelPath(typeof req.query.file === "string" ? req.query.file : "");
      if (!lex.ok) return sendError(res, 400, "invalid_path", lex.reason);
      const cls = classify(lex.rel, { layout: found.dp.layout, template: found.dp.template });
      const type = imageTypeOfExt(path.extname(lex.rel).slice(1));
      const video = isReviewableVideo(lex.rel, { layout: found.dp.layout, template: found.dp.template });
      const max = req.query.size === undefined ? SIZES[0] : SIZES.find((s) => String(s) === req.query.size);
      if (!max) return sendError(res, 400, "invalid_size", `size must be one of ${SIZES.join(", ")}`);
      if (!video && (!type || !cls.asset || !["current", "previous", "final"].includes(cls.class))) return sendError(res, 404, "not_found", "not a cover of this project");
      const r = await safeResolve(found.abs, lex.rel);
      if (!r.ok) return sendError(res, r.status === 403 ? 403 : 404, r.status === 403 ? "outside_root" : "not_found", r.status === 403 ? r.reason : "not found");

      const fh = await fsp.open(r.abs, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0)).catch(() => null);
      if (!fh) return sendError(res, 404, "not_found", "not found");
      let jpg: Buffer | null;
      try {
        const st = await fh.stat();
        if (!st.isFile() || (!video && st.size > MAX_ASSET_IMAGE_BYTES) || !(await openedInside(fh.fd, st, found.abs, r.abs))) return sendError(res, 404, "not_found", "not found");
        const id = createHash("sha256").update(`${r.abs}\u0000${st.size}\u0000${Math.floor(st.mtimeMs)}`).digest("hex").slice(0, 32);
        const out = path.join(opts.cacheDir, id, `image-${max}.jpg`);
        jpg = await fsp.readFile(out).catch(() => null);
        if (!jpg) {
          let job = making.get(out);
          if (!job) {
            job = run(async () => {
              const ffmpeg = await findBinary("ffmpeg");
              if (!ffmpeg) return null;
              let made: Buffer | null = null;
              if (video) made = (await shrink(ffmpeg, { video: r.abs, at: FRAME_AT }, max)) ?? (await shrink(ffmpeg, { video: r.abs, at: 0 }, max)); // shorter than that
              else {
                const image = await fh.readFile();
                if (sniffImage(image) === type) made = await shrink(ffmpeg, { image }, max);
              }
              if (made) {
                await fsp.mkdir(path.dirname(out), { recursive: true });
                const tmp = `${out}.${process.pid}.${Date.now()}.tmp`;
                await fsp.writeFile(tmp, made);
                await fsp.rename(tmp, out);
              }
              return made;
            });
            making.set(out, job);
            const done = () => void making.delete(out);
            job.then(done, done);
          }
          jpg = await job;
        }
      } finally {
        await fh.close().catch(() => {});
      }
      if (!jpg) return sendError(res, 404, "not_found", "no thumbnail (ffmpeg missing, or not a readable image)");
      res.setHeader("Content-Type", "image/jpeg");
      res.setHeader("Cache-Control", "private, max-age=86400"); // the list adds the file's time to the address
      res.end(jpg);
    })().catch(next);
  });
}
