/**
 * BL-125 — audio options in a thread: which component draws each file, where playback starts when the option changes,
 * and "only one thing plays". Pure helpers; the component is components/AudioOptions.tsx.
 */
import type { Attachment, ThreadMessage } from "@core/schema";

// --------------------------------------------------------------- what draws it ----

/** `audio` = a player row, `visual` = image / video thumbnail (and Compare), `file` = text, PDF and the rest: a row that opens the preview. */
export type AttachmentGroup = "visual" | "audio" | "file";

export function attachmentGroup(a: Pick<Attachment, "kind">): AttachmentGroup {
  if (a.kind === "audio") return "audio";
  return a.kind === "image" || a.kind === "video" ? "visual" : "file";
}

export interface GroupedAttachment {
  a: Attachment;
  /** position in the message: the address of the file, kept when a mixed set is split into groups */
  index: number;
}

/** The files of a message by how they are drawn; groups in the order their first file was attached. */
export function groupAttachments(items: Attachment[]): { group: AttachmentGroup; items: GroupedAttachment[] }[] {
  const out: { group: AttachmentGroup; items: GroupedAttachment[] }[] = [];
  items.forEach((a, index) => {
    const group = attachmentGroup(a);
    let g = out.find((x) => x.group === group);
    if (!g) out.push((g = { group, items: [] }));
    g.items.push({ a, index });
  });
  return out;
}

/** The files of `group` in a message, with their positions. */
export const itemsOf = (items: Attachment[], group: AttachmentGroup): GroupedAttachment[] =>
  items.map((a, index) => ({ a, index })).filter((x) => attachmentGroup(x.a) === group);

/**
 * The file of message `message` the human answered about last, or null. An `about` names a path, so it belongs to the
 * latest earlier message that carries it (the same rule as the "About" chip).
 */
export function answeredPath(thread: ThreadMessage[], message: number): string | null {
  for (let m = thread.length - 1; m > message; m--) {
    const path = thread[m].about?.path;
    if (!path) continue;
    for (let k = m - 1; k >= message; k--) {
      if (thread[k].author !== "agent" || !thread[k].attachments?.some((a) => a.path === path)) continue;
      if (k === message) return path;
      break;
    }
  }
  return null;
}

// --------------------------------------------------------------- A/B position ----

/** Where an option starts: the shared position, or 0 when this file ends before (or right at) it. */
export function startPosition(position: number, duration: number | null): number {
  if (!Number.isFinite(position) || position <= 0) return 0;
  return duration != null && Number.isFinite(duration) && position >= duration - 0.05 ? 0 : position;
}

/** Length of a file as shown: the nearest second (a 30 s AAC file reads 29.98 s). */
export const formatLength = (s: number | null): string => formatDuration(s == null ? null : Math.round(s));

/** `0:07`, `1:02:03` */
export function formatDuration(s: number | null): string {
  if (s == null || !Number.isFinite(s) || s < 0) return "–:––";
  const t = Math.floor(s + 0.001);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), sec = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** One SVG path with a centred bar per peak, in a viewBox of `peaks.length` × 100. */
export function wavePath(peaks: number[]): string {
  return peaks
    .map((p, i) => {
      const h = Math.max(4, Math.min(1, p || 0) * 100);
      return `M${i + 0.2} ${(50 - h / 2).toFixed(1)}h0.6v${h.toFixed(1)}h-0.6z`;
    })
    .join("");
}

// --------------------------------------------------------------- one at a time ----

/** Marks the <audio> of an option; everything else on the page (review video, previews) has no mark. */
export const OPTION_MEDIA_ATTR = "data-option-audio";

export interface MediaLike {
  paused: boolean;
  pause(): void;
  hasAttribute(name: string): boolean;
}

/**
 * What must stop when `started` plays: everything else when it is an option, the options when it is not. Media that are
 * not options keep their own behaviour among themselves.
 */
export function mediaToPause<T extends MediaLike>(started: T, all: Iterable<T>): T[] {
  const option = started.hasAttribute(OPTION_MEDIA_ATTR);
  return [...all].filter((m) => m !== started && !m.paused && (option || m.hasAttribute(OPTION_MEDIA_ATTR)));
}

export function pauseOthers(started: HTMLMediaElement): void {
  for (const m of mediaToPause<HTMLMediaElement>(started, document.querySelectorAll<HTMLMediaElement>("video, audio"))) m.pause();
}

let watchers = 0;
// media events do not bubble, but they are captured
const onAnyPlay = (e: Event) => { if (e.target instanceof HTMLMediaElement) pauseOthers(e.target); };

/** While at least one group of options is on screen, starting any media of the page applies `mediaToPause`. */
export function watchSinglePlayback(): () => void {
  if (watchers++ === 0) document.addEventListener("play", onAnyPlay, true);
  return () => { if (--watchers === 0) document.removeEventListener("play", onAnyPlay, true); };
}
