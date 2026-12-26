/**
 * Context for the agent (EP-005 §5, BL-068): a note or a list of links written from the phone into the project's
 * `contexto/` folder as a plain-text Markdown file the agent reads at the start of its session (PROTOCOL §9.13).
 *
 *  POST /api/project/context {path, kind:"note", text}              -> 201 ContextNoteResponse
 *  POST /api/project/context {path, kind:"link", urls[], text?}     -> 201 ContextNoteResponse
 *
 * Rules
 * - Capability `context.write` (local and owner; the reviewer gets 403 before this runs, and again here).
 * - Name: `<YYYY-MM-DD_HHMMSS>_nota.md` / `_link.md` (server's local time). Never overwrites: the bytes go to a hidden
 *   `.…tmp` file created with O_EXCL|O_NOFOLLOW, fsynced, then `link()`ed to the first free name (`-2`, `-3`…; EEXIST
 *   means taken). Without hard links: O_EXCL create of the final name directly.
 * - Size: the whole file ≤ 64 KB UTF-8 (413). Text must not contain NUL or other control characters except TAB, LF and
 *   CR (400; BL-063). CRLF is kept as sent.
 * - Links: 1–50 absolute `http://` / `https://` URLs (≤ 2048 characters, no spaces or control characters, no user:pass).
 *   Stored as `URL.href` inside `<…>` (the WHATWG serialiser percent-encodes `<`, `>` and spaces, so the autolink can
 *   not be broken out of). **The server never fetches them.**
 * - Confinement: the project path goes through `safeResolve`; `contexto/` comes from the layout and must be a real
 *   directory inside the project without symlinks (shared with uploads.ts), re-checked right before the link.
 * - Rate: ≤ 60 notes/links per principal per minute (429).
 */
import { constants as FS, promises as fsp } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import express, { type Express, type Response } from "express";
import { z } from "zod";
import { checkRelPath, safeResolve, type ContextNoteResponse } from "../core/index.js";
import { can, type Principal } from "./capabilities.js";
import type { ProjectIndex } from "./projects.js";
import { assertPlainDir, destDirOf, UploadError } from "./uploads.js";

export const MAX_CONTEXT_BYTES = 64 * 1024;
export const MAX_LINKS = 50;
export const MAX_URL_LENGTH = 2048;
export const CONTEXT_RATE = { max: 60, windowMs: 60_000 };

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** `YYYY-MM-DD_HHMMSS` in local time. */
export function contextStamp(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** The file name for a note or a link list (before collision suffixes). */
export function contextFileName(kind: "note" | "link", d: Date): string {
  return `${contextStamp(d)}_${kind === "note" ? "nota" : "link"}.md`;
}

/** `name` with `-n` before `.md` (n ≥ 2). */
export function contextSuffixed(name: string, n: number): string {
  return n <= 1 ? name : name.replace(/\.md$/, `-${n}.md`);
}

export type UrlCheck = { ok: true; href: string } | { ok: false; reason: string };

/** An absolute http(s) URL, normalised. Pure; nothing is fetched. */
export function checkContextUrl(input: unknown): UrlCheck {
  if (typeof input !== "string") return { ok: false, reason: "a link must be text" };
  const s = input.trim();
  if (!s) return { ok: false, reason: "a link is empty" };
  if (s.length > MAX_URL_LENGTH) return { ok: false, reason: `a link is longer than ${MAX_URL_LENGTH} characters` };
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(s)) return { ok: false, reason: "a link must not contain spaces or control characters" };
  if (!/^https?:\/\//i.test(s)) return { ok: false, reason: "a link must start with http:// or https://" };
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, reason: "not a valid link" };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, reason: "a link must start with http:// or https://" };
  if (!u.hostname) return { ok: false, reason: "a link needs a host" };
  if (u.username || u.password) return { ok: false, reason: "a link must not carry a user name or password" };
  if (u.href.length > MAX_URL_LENGTH * 3) return { ok: false, reason: "a link is too long" };
  return { ok: true, href: u.href };
}

const Body = z.discriminatedUnion("kind", [
  z.object({ path: z.string().min(1).max(4096), kind: z.literal("note"), text: z.string().max(MAX_CONTEXT_BYTES * 2) }).strict(),
  z
    .object({
      path: z.string().min(1).max(4096),
      kind: z.literal("link"),
      urls: z.array(z.string().max(MAX_URL_LENGTH * 2)).min(1).max(MAX_LINKS),
      text: z.string().max(MAX_CONTEXT_BYTES * 2).optional(),
    })
    .strict(),
]);
export type ContextBody = z.infer<typeof Body>;

export type Rendered = { ok: true; content: string } | { ok: false; status: 400 | 413; reason: string };

/** The file content for a valid body. Pure. */
export function renderContext(body: ContextBody): Rendered {
  const text = body.text ?? "";
  if (text.includes("\u0000")) return { ok: false, status: 400, reason: "the text must not contain NUL characters" };
  // BL-063: plain text for agents and terminals: no ESC/CSI/OSC sequences, backspaces or C1 controls (TAB, LF, CR kept)
  // eslint-disable-next-line no-control-regex
  if (/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text)) return { ok: false, status: 400, reason: "the text must not contain control characters" };
  let content: string;
  if (body.kind === "note") {
    if (!text.trim()) return { ok: false, status: 400, reason: "the note is empty" };
    content = text.endsWith("\n") ? text : `${text}\n`;
  } else {
    const hrefs: string[] = [];
    for (const raw of body.urls) {
      const c = checkContextUrl(raw);
      if (!c.ok) return { ok: false, status: 400, reason: c.reason };
      if (!hrefs.includes(c.href)) hrefs.push(c.href);
    }
    const note = text.trim();
    content = `# Links\n\n${hrefs.map((h) => `- <${h}>`).join("\n")}\n${note ? `\n${note}\n` : ""}`;
  }
  if (Buffer.byteLength(content, "utf8") > MAX_CONTEXT_BYTES) return { ok: false, status: 413, reason: "the text is larger than 64 KB" };
  return { ok: true, content };
}

const isEexist = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "EEXIST";
const NO_LINK = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"]);

/** Writes `content` under a free name derived from `name` in `dir`; never overwrites. Returns the name used. */
export async function writeNew(
  projectReal: string,
  dir: string,
  name: string,
  content: string,
  link: (a: string, b: string) => Promise<void> = (a, b) => fsp.link(a, b),
): Promise<string> {
  const flags = FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW;
  const tmp = path.join(dir, `.${name}.${randomBytes(8).toString("hex")}.tmp`);
  const fh = await fsp.open(tmp, flags, 0o644);
  try {
    await fh.writeFile(content, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  try {
    await assertPlainDir(projectReal, dir); // TOCTOU: the folder is still ours right before the name appears
    let useLink = true;
    for (let n = 1; n <= 1000; n++) {
      const candidate = contextSuffixed(name, n);
      const target = path.join(dir, candidate);
      if (useLink) {
        try {
          await link(tmp, target);
          return candidate;
        } catch (e) {
          if (isEexist(e)) continue;
          if (!NO_LINK.has((e as NodeJS.ErrnoException).code ?? "")) throw e;
          useLink = false;
        }
      }
      try {
        const out = await fsp.open(target, flags, 0o644);
        try {
          await out.writeFile(content, "utf8");
          await out.sync();
        } finally {
          await out.close();
        }
        return candidate;
      } catch (e) {
        if (isEexist(e)) continue;
        throw e;
      }
    }
    throw new UploadError(409, "conflict", "too many notes with this name");
  } finally {
    await fsp.unlink(tmp).catch(() => undefined);
  }
}

export interface ContextRoutesOptions {
  index: ProjectIndex | null;
  now?: () => Date;
  /** tests force the no-hard-link fallback */
  link?: (a: string, b: string) => Promise<void>;
}

function send(res: Response, e: UploadError): void {
  for (const [k, v] of Object.entries(e.headers)) res.setHeader(k, v);
  res.status(e.status).json({ error: e.message, code: e.code, ...e.extra });
}

/** Mounts `POST /api/project/context`. Before the `/api` catch-all; capabilities.ts maps it to `context.write`. */
export function mountContextRoutes(app: Express, opts: ContextRoutesOptions): void {
  const hits = new Map<Principal, number[]>();
  const now = opts.now ?? (() => new Date());
  app.post("/api/project/context", express.json({ limit: "512kb" }), (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    const principal = (res.locals.principal as Principal | undefined) ?? "reviewer";
    const run = async () => {
      if (!can(principal, "context.write")) throw new UploadError(403, "forbidden", "not available for this access");
      if (!opts.index) throw new UploadError(404, "no_root", "no projects root is configured (start with `frameback serve --root <dir>`)");
      const parsed = Body.safeParse(req.body);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw new UploadError(400, "invalid_path", `${issue?.path.join(".") || "body"}: ${issue?.message ?? "invalid"}`);
      }
      const body = parsed.data;
      const rendered = renderContext(body);
      if (!rendered.ok) throw new UploadError(rendered.status, rendered.status === 413 ? "too_large" : "invalid_path", rendered.reason);
      const lex = checkRelPath(body.path);
      if (!lex.ok || lex.rel === "") throw new UploadError(400, "invalid_path", lex.ok ? "path is required" : lex.reason);
      const r = await safeResolve(opts.index.root, lex.rel);
      if (!r.ok) throw new UploadError(r.status, r.code === "outside_root" ? "outside_root" : r.status === 404 ? "not_found" : "invalid_path", r.reason);
      const dp = await opts.index.find(lex.rel);
      if (!dp) throw new UploadError(404, "not_found", "not a project");
      const t = Date.now();
      const recent = (hits.get(principal) ?? []).filter((h) => t - h < CONTEXT_RATE.windowMs);
      if (recent.length >= CONTEXT_RATE.max) {
        hits.set(principal, recent);
        throw new UploadError(429, "too_many_requests", "too many notes in a minute; wait a little", {}, { "Retry-After": "60" });
      }
      recent.push(t);
      hits.set(principal, recent);
      const dir = await destDirOf(r.abs, dp, "context", true);
      if (!dir) throw new UploadError(404, "not_found", "the project has no context folder");
      const projectReal = await fsp.realpath(r.abs);
      const name = await writeNew(projectReal, dir, contextFileName(body.kind, now()), rendered.content, opts.link);
      const rel = path.relative(projectReal, path.join(dir, name)).split(path.sep).join("/");
      const out: ContextNoteResponse = { path: dp.path, file: rel, name, bytes: Buffer.byteLength(rendered.content, "utf8") };
      res.status(201).json(out);
    };
    run().catch((e) => {
      if (e instanceof UploadError) return send(res, e);
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === "ENOSPC") return send(res, new UploadError(507, "no_space", "the disk is full"));
      if (code === "EACCES" || code === "EPERM" || code === "ELOOP") return send(res, new UploadError(403, "forbidden", "the context folder is not writable"));
      next(e);
    });
  });
}
