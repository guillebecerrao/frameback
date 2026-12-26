/**
 * BL-089 — files in agent replies: pure helpers for the thread thumbnails, the compare grid and the preview.
 * The bytes come from `GET /media/:rid/attachments/:commentId/:message/:index` (addressed by position, never by path).
 */
import type { FileEntry } from "@core/api";
import type { Attachment, Comment, ThreadMessage } from "@core/schema";

export interface AttachmentAddress {
  message: number;
  index: number;
}

export function attachmentUrl(rid: string, commentId: string, at: AttachmentAddress, opts: { download?: boolean } = {}): string {
  return `/media/${encodeURIComponent(rid)}/attachments/${encodeURIComponent(commentId)}/${at.message}/${at.index}${opts.download ? "?download=1" : ""}`;
}

/** File name of an attachment (its last path segment). */
export function attachmentName(a: Pick<Attachment, "path">): string {
  const i = a.path.lastIndexOf("/");
  return i >= 0 ? a.path.slice(i + 1) : a.path;
}

/** What the thumbnail says: the agent's label, else the file name. */
export function attachmentTitle(a: Pick<Attachment, "path" | "label">): string {
  return a.label?.trim() || attachmentName(a);
}

const KIND_TO_MEDIA: Record<NonNullable<Attachment["kind"]>, FileEntry["media"]> = {
  image: "image", video: "video", audio: "audio", text: "text", pdf: "pdf", other: "other",
};

/** How the thumbnail draws it. Images only when the browser may render them inline (same rule as the server). */
export function thumbKind(a: Pick<Attachment, "path" | "kind">): "image" | "video" | "card" {
  const ext = attachmentName(a).toLowerCase().split(".").pop() ?? "";
  const kind = a.kind ?? "other";
  if (kind === "image" && ["jpg", "jpeg", "png", "webp", "gif"].includes(ext)) return "image";
  if (kind === "video" && ["mp4", "m4v", "mov", "webm"].includes(ext)) return "video";
  return "card";
}

/** A FileEntry for the Files preview pane (size/mtime known only after a HEAD request). */
export function attachmentEntry(a: Attachment, facts: { size?: number | null; mtime?: string | null } = {}): FileEntry {
  return {
    name: attachmentName(a),
    path: a.path,
    type: "file",
    size: facts.size ?? null,
    mtime: facts.mtime ?? null,
    class: "other",
    media: KIND_TO_MEDIA[a.kind ?? "other"] ?? "other",
  };
}

/** Where `path` was attached in this thread (the latest agent message that carries it). */
export function findAttachment(thread: ThreadMessage[], path: string): AttachmentAddress | null {
  for (let m = thread.length - 1; m >= 0; m--) {
    const msg = thread[m];
    if (msg.author !== "agent" || !msg.attachments) continue;
    const index = msg.attachments.findIndex((a) => a.path === path);
    if (index >= 0) return { message: m, index };
  }
  return null;
}

/** The agent opened this comment itself (`frameback reply --general`). */
export const isAgentOpened = (c: Pick<Comment, "openedBy">): boolean => c.openedBy === "agent";

/** Thread messages to draw: for an agent-opened comment the body IS the first message, so it is not repeated. */
export function hidesBody(c: Pick<Comment, "openedBy" | "thread">): boolean {
  return isAgentOpened(c) && c.thread[0]?.author === "agent";
}
