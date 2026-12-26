/**
 * App icons (BL-092): favicon, iPhone home-screen icon and web manifest.
 *
 * Frameback ships a neutral icon in web/public (built into dist/web). A user may drop their own icon in
 * `$FRAMEBACK_HOME/icon/` (default `~/.frameback/icon/`): when one of the files below exists there, it is served in place
 * of the product file of the same role, for every principal. Icons are static, non-sensitive assets, and browsers fetch
 * them without credentials (the manifest always; iOS often for apple-touch-icon), so these few fixed paths answer
 * before the share gate, without a key, and never count as a failed attempt.
 *
 * Confinement: FRAMEBACK_HOME also holds the paired-device registry (devices.json). Nothing from the request ever
 * becomes part of a file path: each URL maps to fixed file names. A personal file is served only if it is a regular file
 * whose real path stays inside the real `icon/` folder, below a size cap, and whose bytes are a PNG (PNG roles) or an
 * SVG document (SVG roles). Anything else falls back to the product icon. SVGs are sent with a sandboxing CSP, so a
 * script inside one never runs in Frameback's origin.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import type { NextFunction, Request, RequestHandler, Response } from "express";

type Kind = "png" | "svg" | "manifest";
interface IconRoute {
  kind: Kind;
  /** file in web/public (dist/web) */
  product: string;
  /** candidate file names in $FRAMEBACK_HOME/icon/, first existing valid one wins */
  personal: string[];
}

/** URL path -> role. The only paths this module answers; matched exactly (case-sensitive). */
export const ICON_ROUTES: Readonly<Record<string, IconRoute>> = Object.freeze({
  "/favicon.svg": { kind: "svg", product: "favicon.svg", personal: ["favicon.svg", "icon.svg"] },
  "/icon.svg": { kind: "svg", product: "icon.svg", personal: ["icon.svg"] },
  "/favicon-32.png": { kind: "png", product: "favicon-32.png", personal: ["favicon-32.png"] },
  "/apple-touch-icon.png": { kind: "png", product: "apple-touch-icon.png", personal: ["icon-180.png", "apple-touch-icon.png"] },
  "/icon-192.png": { kind: "png", product: "icon-192.png", personal: ["icon-192.png"] },
  "/icon-512.png": { kind: "png", product: "icon-512.png", personal: ["icon-512.png"] },
  "/manifest.webmanifest": { kind: "manifest", product: "manifest.webmanifest", personal: [] },
});

/** Personal icon files larger than this are ignored (a 512 px PNG is far below it). */
export const MAX_ICON_BYTES = 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TYPES: Record<Kind, string> = { png: "image/png", svg: "image/svg+xml", manifest: "application/manifest+json; charset=utf-8" };
const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

export function isIconPath(p: string): boolean {
  return Object.prototype.hasOwnProperty.call(ICON_ROUTES, p);
}

function looksLike(kind: Kind, buf: Buffer): boolean {
  if (kind === "png") return buf.length > PNG_MAGIC.length && buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
  if (kind === "svg") {
    const head = buf.subarray(0, 4096).toString("utf8").replace(/^﻿/, "").trimStart();
    return /^(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head);
  }
  return false;
}

/** A valid personal icon for `route`, or undefined (missing, not a regular file, escaping icon/, too big, wrong bytes). */
async function personalIcon(iconDir: string, route: IconRoute): Promise<Buffer | undefined> {
  if (route.personal.length === 0) return undefined;
  let realDir: string;
  try {
    realDir = await fs.realpath(iconDir);
    if (!(await fs.stat(realDir)).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  for (const name of route.personal) {
    try {
      const real = await fs.realpath(path.join(realDir, name));
      if (path.dirname(real) !== realDir) continue; // a symlink pointing elsewhere (e.g. ../devices.json)
      const st = await fs.stat(real);
      if (!st.isFile() || st.size === 0 || st.size > MAX_ICON_BYTES) continue;
      const buf = await fs.readFile(real);
      if (buf.length <= MAX_ICON_BYTES && looksLike(route.kind, buf)) return buf;
    } catch {
      // missing or unreadable: try the next name, then the product icon
    }
  }
  return undefined;
}

export interface IconOptions {
  /** `$FRAMEBACK_HOME` (the personal icon lives in its `icon/` folder) */
  home: string;
  /** dist/web with the product icons; undefined (UI not built) => only personal icons, the rest falls through */
  webDir?: string;
}

/**
 * Middleware answering GET/HEAD on ICON_ROUTES; every other request goes on untouched. Personal files are read per
 * request (they are tiny), so dropping or removing an icon needs no restart.
 */
export function iconHandler(opts: IconOptions): RequestHandler {
  const iconDir = path.join(opts.home, "icon");
  return (req: Request, res: Response, next: NextFunction) => {
    if ((req.method !== "GET" && req.method !== "HEAD") || !isIconPath(req.path)) return next();
    const route = ICON_ROUTES[req.path];
    (async () => {
      let body = await personalIcon(iconDir, route);
      const source = body ? "personal" : "product";
      if (!body && opts.webDir) body = await fs.readFile(path.join(opts.webDir, route.product)).catch(() => undefined);
      if (!body) return next();
      res.setHeader("Content-Type", TYPES[route.kind]);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("X-Frameback-Icon", source);
      if (route.kind === "svg") res.setHeader("Content-Security-Policy", SVG_CSP);
      res.status(200).send(body);
    })().catch(next);
  };
}
