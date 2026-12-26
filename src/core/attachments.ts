/**
 * BL-089 — files in agent replies. The agent delivers prototypes or variations in the thread of a comment (or in a
 * message of its own, `--general`), the reviewer previews them in Frameback and answers about one of them.
 *
 * Attachment root of a review: the project folder (`proyecto.json` / `frameback.project.json`, or the template parent of
 * `entregas/`), else the video's own folder (loose videos, legacy projects) — the same root the version chain uses
 * (`chainContext`). Stored paths are relative to it.
 *
 * Every attachment is checked twice: when it is written (`resolveAttachments`, the only way CLI and MCP write them) and
 * when it is served (`attachmentFile`, used by `GET /media/:rid/attachments/...`). Both run `checkAttachment`: lexical
 * check, never hidden (dot-files, `review/` dirs, sidecars, `.part`), `safeResolve` against the real root (symlinks that
 * leave it are refused), regular file.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { chainContext } from "./chain.js";
import { checkRelPath, classify, mediaKindOf, safeResolve } from "./project.js";
import { ATTACHMENT_LIMITS, Attachment, type AttachmentKind, type Comment } from "./schema.js";
import { StoreError, addThreadMessage, fromReview, openAgentComment, readComment, readReview } from "./store.js";

/** What an agent passes: a path (relative to the attachment root, relative to `cwd`, or absolute), an optional label and kind. */
export interface AttachmentInput {
  path: string;
  label?: string | null;
  kind?: AttachmentKind;
}

/** Real path of the review's attachment root (see the module comment). */
export async function attachmentRoot(reviewDir: string): Promise<string> {
  const review = await readReview(reviewDir);
  const video = fromReview(reviewDir, review.video.file);
  const ctx = await chainContext(video);
  const root = ctx?.root ?? path.dirname(video);
  return fs.realpath(root);
}

/** Display kind from the file name. */
export function attachmentKindOf(name: string): AttachmentKind {
  const m = mediaKindOf(name);
  if (m === "video" || m === "image" || m === "audio" || m === "pdf") return m;
  if (m === "text" || m === "subtitle") return "text";
  return "other";
}

export type AttachmentCheck = { ok: true; abs: string; rel: string } | { ok: false; status: 400 | 403 | 404; reason: string };

/**
 * Is `rel` a file that may be attached / served from `root`? Lexical rules, never hidden, confined to the real root
 * (symlinks resolved), an existing regular file. Reasons never carry absolute paths.
 */
export async function checkAttachment(root: string, rel: string): Promise<AttachmentCheck> {
  const lex = checkRelPath(rel);
  if (!lex.ok) return { ok: false, status: 400, reason: lex.reason };
  if (lex.rel === "") return { ok: false, status: 400, reason: "an attachment must be a file" };
  if (classify(lex.rel).class === "hidden") return { ok: false, status: 404, reason: "hidden files (dot-files, review/ folders, sidecars, partial uploads) cannot be attached" };
  const r = await safeResolve(root, lex.rel);
  if (!r.ok) return { ok: false, status: r.status, reason: r.code === "outside_root" ? "the file is outside the project (symlink)" : r.reason };
  const st = await fs.stat(r.abs).catch(() => null);
  if (!st?.isFile()) return { ok: false, status: st ? 400 : 404, reason: st ? "an attachment must be a regular file" : "not found" };
  return { ok: true, abs: r.abs, rel: lex.rel };
}

const toPosix = (p: string) => p.split(path.sep).join("/");
const isInside = (root: string, abs: string) => abs === root || abs.startsWith(root + path.sep);

/** Real path of `abs` if it exists, else `abs` itself. */
async function realOrSame(abs: string): Promise<string> {
  return fs.realpath(abs).catch(() => abs);
}

/**
 * Turns the agent's inputs into stored attachments, or throws a clear `StoreError("invalid")`.
 * - absolute path: must be inside the attachment root; stored relative to it;
 * - relative path: relative to the attachment root (the protocol's meaning); if no such file exists there, relative to
 *   `cwd` (the agent's working directory), which must also land inside the root.
 */
export async function resolveAttachments(reviewDir: string, inputs: AttachmentInput[], cwd = process.cwd()): Promise<Attachment[]> {
  if (!inputs.length) return [];
  if (inputs.length > ATTACHMENT_LIMITS.perMessage) throw new StoreError("invalid", `at most ${ATTACHMENT_LIMITS.perMessage} attachments per message`);
  const root = await attachmentRoot(reviewDir);
  const where = `the project folder (${root})`;
  const out: Attachment[] = [];
  for (const input of inputs) {
    const raw = String(input.path ?? "").trim();
    if (!raw) throw new StoreError("invalid", "empty attachment path");
    let rel: string | null = null;
    if (path.isAbsolute(raw)) {
      const abs = await realOrSame(path.resolve(raw));
      if (!isInside(root, abs) || abs === root) throw new StoreError("invalid", `attachment ${raw} is outside ${where}: only files inside it can be attached`);
      rel = toPosix(path.relative(root, abs));
    } else {
      const asProject = toPosix(path.normalize(raw));
      const projectHit = !asProject.startsWith("../") && asProject !== ".." && (await checkAttachment(root, asProject)).ok;
      if (projectHit) rel = asProject;
      else {
        const abs = await realOrSame(path.resolve(cwd, raw));
        if (!isInside(root, abs) || abs === root) throw new StoreError("invalid", `attachment ${raw} is outside ${where} (relative paths are read from the project folder, then from the current directory)`);
        rel = toPosix(path.relative(root, abs));
      }
    }
    const check = await checkAttachment(root, rel);
    if (!check.ok) throw new StoreError("invalid", `attachment ${raw}: ${check.reason}`);
    if (out.some((a) => a.path === check.rel)) continue; // the same file twice is one attachment
    const label = input.label?.trim() ? input.label.trim() : undefined;
    out.push(Attachment.parse({ path: check.rel, ...(label ? { label } : {}), kind: input.kind ?? attachmentKindOf(check.rel) }));
  }
  return out;
}

export interface AgentReplyInput {
  /** the comment to answer; omit with `general: true` to open a message of the agent's own */
  commentId?: string;
  general?: boolean;
  text: string;
  asks?: boolean;
  attachments?: AttachmentInput[];
  /** base for relative attachment paths that are not project-relative (CLI: process.cwd(); MCP: its root) */
  cwd?: string;
}

/** The agent answers a comment (or opens its own general message) with optional attachments. */
export async function agentReply(reviewDir: string, input: AgentReplyInput): Promise<Comment> {
  if (input.general && input.commentId) throw new StoreError("invalid", "pass either a comment id or general, not both");
  if (!input.general && !input.commentId) throw new StoreError("invalid", "pass the comment to answer, or general to open a message of your own");
  if (!input.text.trim()) throw new StoreError("invalid", "empty message");
  const attachments = await resolveAttachments(reviewDir, input.attachments ?? [], input.cwd);
  if (input.general) return openAgentComment(reviewDir, input.text, { asks: input.asks === true, attachments });
  return addThreadMessage(reviewDir, input.commentId!, "agent", input.text, { asks: input.asks === true, attachments });
}

/**
 * The file behind attachment `index` of thread message `message` of comment `commentId`, re-validated now (serve time).
 * Only agent messages carry attachments; deleted comments serve nothing.
 */
export async function attachmentFile(
  reviewDir: string, commentId: string, message: number, index: number,
): Promise<{ ok: true; abs: string; rel: string; root: string; attachment: Attachment } | { ok: false; status: 400 | 403 | 404; reason: string }> {
  let c: Comment;
  try {
    c = await readComment(reviewDir, commentId);
  } catch {
    return { ok: false, status: 404, reason: "not found" };
  }
  if (c.human.status === "deleted") return { ok: false, status: 404, reason: "not found" };
  const m = c.thread[message];
  const a = m?.author === "agent" ? m.attachments?.[index] : undefined;
  if (!a) return { ok: false, status: 404, reason: "not found" };
  let root: string;
  try {
    root = await attachmentRoot(reviewDir);
  } catch {
    return { ok: false, status: 404, reason: "not found" };
  }
  const check = await checkAttachment(root, a.path);
  if (!check.ok) return check;
  return { ok: true, abs: check.abs, rel: check.rel, root, attachment: a };
}
