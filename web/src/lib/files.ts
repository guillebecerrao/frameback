/**
 * Files section (EP-006 §7, BL-048): pure helpers for FilesView — URLs, labels, preview decisions, breadcrumbs and
 * the "Save to phone" plan (Web Share with a file, falling back to a normal download). No DOM access at import time.
 */
import type { FileEntry, FilesShortcut, FilesShortcutKey, FilesSort } from "@core/api";

/** Text is previewed inline up to this size (same limit as the server, src/server/files.ts). */
export const TEXT_PREVIEW_MAX = 1024 * 1024;
/** Above this, "Save to phone" would hold too much in the phone's memory: it downloads instead. */
export const SHARE_MAX_BYTES = 1536 * 1024 * 1024;

// ---------------------------------------------------------------------- URLs ----

export function filesListUrl(projectPath: string, dir: string, opts: { cursor?: string | null; sort?: FilesSort } = {}): string {
  const q = new URLSearchParams({ path: projectPath, dir });
  if (opts.sort && opts.sort !== "name") q.set("sort", opts.sort);
  if (opts.cursor) q.set("cursor", opts.cursor);
  return `/api/project/files?${q}`;
}

/**
 * A file given with what identifies its content gets it in the address. A final keeps its name when another version is approved:
 * without this the browser goes on showing the one it had loaded. Pass the whole file wherever a final is shown.
 */
export function fileUrl(projectPath: string, file: string | { path: string; size?: number | null; mtime?: string | null; sha256?: string }, opts: { download?: boolean; /** only if it still is the content of this token (approving) */ seen?: string } = {}): string {
  const f = typeof file === "string" ? { path: file } : file;
  const q = new URLSearchParams({ path: projectPath, file: f.path });
  if (opts.download) q.set("download", "1");
  if (opts.seen) q.set("seen", opts.seen);
  const v = [f.sha256, f.mtime && Date.parse(f.mtime), f.size].filter((x) => x != null && x !== "").join("-");
  if (v) q.set("v", v);
  return `/media/project/file?${q}`;
}

// -------------------------------------------------------------------- labels ----

export const SHORTCUT_LABELS: Record<FilesShortcutKey, string> = {
  final: "Final",
  deliveries: "In review",
  raw: "Raw",
  context: "Context",
  workshop: "Agent workshop",
};

/** The four fixed accesses, in order (the workshop is shown folded at the bottom, not as an access). */
export function mainShortcuts(shortcuts: FilesShortcut[] | undefined): FilesShortcut[] {
  const order: FilesShortcutKey[] = ["final", "deliveries", "raw", "context"];
  return order.map((k) => shortcuts?.find((s) => s.key === k)).filter((s): s is FilesShortcut => !!s);
}

export function workshopShortcut(shortcuts: FilesShortcut[] | undefined): FilesShortcut | null {
  return shortcuts?.find((s) => s.key === "workshop") ?? null;
}

/** The shortcut a directory belongs to (for highlighting the active access). */
export function activeShortcut(dir: string, shortcuts: FilesShortcut[] | undefined): FilesShortcutKey | null {
  let best: FilesShortcut | null = null;
  for (const s of shortcuts ?? []) {
    if (dir === s.dir || dir.startsWith(`${s.dir}/`)) if (!best || s.dir.length > best.dir.length) best = s;
  }
  // `entregas/<piece>/anteriores` is part of "In review"
  return best?.key ?? null;
}

/**
 * BL-090: the piece chips under the Final / In review access while one of them is active — one per piece sub-folder
 * (`final/<piece>/`, `entregas/<piece>/`), `current` when `dir` is that folder or inside it. Empty elsewhere.
 */
export function pieceChips(dir: string, shortcuts: FilesShortcut[] | undefined): { id: string; dir: string; current: boolean }[] {
  const key = activeShortcut(dir, shortcuts);
  if (key !== "final" && key !== "deliveries") return [];
  const s = shortcuts?.find((x) => x.key === key);
  return (s?.pieces ?? []).map((p) => ({ id: p.id, dir: p.dir, current: dir === p.dir || dir.startsWith(`${p.dir}/`) }));
}

export function formatSize(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")} ${units[i]}`;
}

/** Short relative date for the list: "just now", "5 min ago", "3 h ago", "yesterday", "12 Nov", "12 Nov 2025". */
export function formatDate(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, (now - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  if (s < 2 * 86400) return "yesterday";
  const d = new Date(t);
  const month = d.toLocaleString("en", { month: "short" });
  return d.getFullYear() === new Date(now).getFullYear() ? `${d.getDate()} ${month}` : `${d.getDate()} ${month} ${d.getFullYear()}`;
}

/** The badge of an entry: `final ✓`, `v07`, `v07 · b`, or `unclassified`. */
export function badgeOf(e: FileEntry): { text: string; tone: "final" | "version" | "warn" } | null {
  if (e.type !== "file") return null;
  if (e.class === "unclassified") return { text: "unclassified", tone: "warn" };
  const a = e.asset;
  if (!a || a.sidecar) return null;
  if (a.final) return { text: "final ✓", tone: "final" };
  if (a.version == null) return null;
  const v = `v${String(a.version).padStart(2, "0")}`;
  return { text: a.variant ? `${v} · ${a.variant}` : v, tone: "version" };
}

export function typeLabel(e: FileEntry): string {
  if (e.type === "dir") return "Folder";
  const ext = e.name.includes(".") ? e.name.slice(e.name.lastIndexOf(".") + 1).toUpperCase() : "";
  const kind: Record<string, string> = { video: "Video", image: "Image", audio: "Audio", text: "Text", subtitle: "Subtitles", pdf: "PDF", data: "Data", other: "File" };
  return ext ? `${kind[e.media] ?? "File"} · ${ext}` : kind[e.media] ?? "File";
}

// --------------------------------------------------------------- breadcrumbs ----

export interface Crumb {
  label: string;
  dir: string;
}

/** `entregas/reel/anteriores` → Project › entregas › reel › anteriores (each with the dir it opens). */
export function breadcrumbs(dir: string, rootLabel: string): Crumb[] {
  const out: Crumb[] = [{ label: rootLabel, dir: "" }];
  if (!dir) return out;
  const segs = dir.split("/");
  segs.forEach((s, i) => out.push({ label: s, dir: segs.slice(0, i + 1).join("/") }));
  return out;
}

export function parentDir(dir: string): string {
  return dir.includes("/") ? dir.slice(0, dir.lastIndexOf("/")) : "";
}

/** At the project root the workshop folder is not a row: it is the folded "Agent workshop" section. */
export function splitWorkshop(entries: FileEntry[], dir: string, workshop: FilesShortcut | null): FileEntry[] {
  if (dir !== "" || !workshop) return entries;
  return entries.filter((e) => !(e.type === "dir" && e.path === workshop.dir));
}

// ------------------------------------------------------------------ preview ----

export type PreviewKind = "video" | "image" | "audio" | "text" | "none";

const INLINE_IMAGE = new Set(["jpg", "jpeg", "png", "webp", "gif"]);
const NEVER_INLINE = new Set(["svg", "svgz", "html", "htm", "xhtml", "xht", "xml", "xsl", "xslt", "js", "mjs", "cjs", "css"]);

const extOf = (name: string) => (name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "");

/** What the preview pane shows; mirrors the server's content policy (it is the server that enforces it). */
export function previewKind(e: Pick<FileEntry, "name" | "media" | "size" | "type">): PreviewKind {
  if (e.type !== "file") return "none";
  const ext = extOf(e.name);
  if (NEVER_INLINE.has(ext)) return "none";
  if (e.media === "video") return "video";
  if (e.media === "audio") return ext === "caf" ? "none" : "audio";
  if (e.media === "image") return INLINE_IMAGE.has(ext) ? "image" : "none";
  if ((e.media === "text" || e.media === "subtitle") && (e.size ?? Infinity) <= TEXT_PREVIEW_MAX) return "text";
  return "none";
}

/** MIME type for the File handed to the share sheet (iOS offers "Save Video"/"Save Image" only for media types). */
export function mimeOf(name: string): string {
  const types: Record<string, string> = {
    mp4: "video/mp4", m4v: "video/x-m4v", mov: "video/quicktime", webm: "video/webm",
    jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", heic: "image/heic", heif: "image/heif",
  };
  return types[extOf(name)] ?? "application/octet-stream";
}

// ------------------------------------------------------------- save to phone ----

/** The bits of `navigator` the share plan needs (injected, so it can be tested without a browser). */
export interface ShareNavigator {
  canShare?: (data: { files: File[] }) => boolean;
  share?: (data: { files: File[]; title?: string }) => Promise<void>;
}

/** Can this browser share a file of this type (the iOS route to "Save Video" in Photos)? */
export function canShareFileType(nav: ShareNavigator | undefined, name: string, makeFile: (name: string, type: string) => File): boolean {
  if (!nav?.canShare || !nav.share) return false;
  try {
    return nav.canShare({ files: [makeFile(name, mimeOf(name))] });
  } catch {
    return false;
  }
}

export type SaveRoute = "share" | "download";

/**
 * How "Save to phone" works for this entry: Web Share with the file (phones that can share files, media only, not too
 * big for memory) or the normal download.
 */
export function saveRoute(e: Pick<FileEntry, "media" | "size" | "type">, env: { coarse: boolean; canShareFiles: boolean }): SaveRoute {
  if (e.type !== "file" || !env.coarse || !env.canShareFiles) return "download";
  if (e.media !== "video" && e.media !== "image") return "download";
  if ((e.size ?? 0) > SHARE_MAX_BYTES) return "download";
  return "share";
}

/** Should the entry show a "Save to phone" action (instead of only "Download")? */
export function offersSaveToPhone(e: Pick<FileEntry, "media" | "size" | "type">, env: { coarse: boolean; canShareFiles: boolean }): boolean {
  return env.coarse && e.type === "file" && (e.media === "video" || e.media === "image");
}

export type ShareOutcome = "shared" | "cancelled" | "needs-gesture" | "unsupported" | "failed";

/**
 * Hands `file` to the share sheet. `needs-gesture`: the browser wants a fresh tap (iOS drops the user activation while
 * a big file downloads), so the UI keeps the file and asks for one more tap.
 */
export async function shareFile(nav: ShareNavigator | undefined, file: File): Promise<ShareOutcome> {
  if (!nav?.share || !nav.canShare) return "unsupported";
  let ok = false;
  try {
    ok = nav.canShare({ files: [file] });
  } catch {
    ok = false;
  }
  if (!ok) return "unsupported";
  try {
    await nav.share({ files: [file], title: file.name });
    return "shared";
  } catch (e) {
    const name = (e as { name?: string })?.name;
    if (name === "AbortError") return "cancelled";
    if (name === "NotAllowedError") return "needs-gesture";
    return "failed";
  }
}

/**
 * Downloads `url` into memory with progress (for the share sheet). Rejects on HTTP errors; `onProgress` gets 0–1, or
 * null when the size is unknown.
 */
export async function fetchWithProgress(url: string, onProgress: (p: number | null) => void, signal?: AbortSignal): Promise<Blob> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  const total = Number(res.headers.get("content-length")) || 0;
  if (!res.body) {
    const blob = await res.blob();
    onProgress(1);
    return blob;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.byteLength;
    onProgress(total ? Math.min(1, got / total) : null);
  }
  return new Blob(chunks as BlobPart[], { type: res.headers.get("content-type") ?? undefined });
}
