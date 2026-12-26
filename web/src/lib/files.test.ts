import { describe, expect, it } from "vitest";
import type { FileEntry, FilesShortcut } from "@core/api";
import {
  activeShortcut,
  badgeOf,
  breadcrumbs,
  canShareFileType,
  fileUrl,
  filesListUrl,
  formatDate,
  formatSize,
  mainShortcuts,
  mimeOf,
  offersSaveToPhone,
  parentDir,
  pieceChips,
  previewKind,
  saveRoute,
  SHARE_MAX_BYTES,
  shareFile,
  splitWorkshop,
  TEXT_PREVIEW_MAX,
  type ShareNavigator,
} from "./files";

const entry = (over: Partial<FileEntry>): FileEntry => ({
  name: "x.mp4",
  path: "entregas/x.mp4",
  type: "file",
  size: 10,
  mtime: "2026-11-22T10:00:00.000Z",
  class: "other",
  media: "video",
  ...over,
});

const SHORTCUTS: FilesShortcut[] = [
  { key: "final", dir: "final", exists: true },
  { key: "deliveries", dir: "entregas", exists: true },
  { key: "raw", dir: "raw", exists: true },
  { key: "context", dir: "contexto", exists: false },
  { key: "workshop", dir: "edit", exists: true },
];

class FakeFile {
  constructor(public parts: unknown[], public name: string, public opts: { type?: string } = {}) {}
  get type() {
    return this.opts.type ?? "";
  }
}
const makeFile = (name: string, type: string) => new FakeFile([], name, { type }) as unknown as File;

describe("urls", () => {
  it("encode the project path, dir and file as query values (never as path segments)", () => {
    expect(filesListUrl("clientes/2026 a&b", "entregas/anteriores")).toBe("/api/project/files?path=clientes%2F2026+a%26b&dir=entregas%2Fanteriores");
    expect(filesListUrl("p", "", { sort: "date", cursor: "abc" })).toBe("/api/project/files?path=p&dir=&sort=date&cursor=abc");
    expect(fileUrl("p", "raw/Ñuñoa #1.mp4")).toBe("/media/project/file?path=p&file=raw%2F%C3%91u%C3%B1oa+%231.mp4");
    expect(fileUrl("p", "a.mp4", { download: true })).toBe("/media/project/file?path=p&file=a.mp4&download=1");
  });
  it("a file on disk carries what identifies its content, so a final approved again is another address", () => {
    const f = { path: "final/a.mp4", size: 10, mtime: "2026-12-19T10:00:00.000Z" };
    expect(fileUrl("p", { ...f, sha256: "ab" })).toBe(`/media/project/file?path=p&file=final%2Fa.mp4&v=ab-${Date.parse(f.mtime)}-10`);
    expect(fileUrl("p", { ...f, sha256: "cd" })).not.toBe(fileUrl("p", { ...f, sha256: "ab" }));
    expect(fileUrl("p", { ...f, mtime: "2026-12-19T10:00:00.001Z" })).not.toBe(fileUrl("p", f));
    expect(fileUrl("p", { path: "a.mp4", sha256: "ab" })).toBe("/media/project/file?path=p&file=a.mp4&v=ab");
  });
});

describe("labels", () => {
  it("formats sizes and dates", () => {
    expect(formatSize(null)).toBe("");
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(1536)).toBe("1.5 KB");
    expect(formatSize(48 * 1024 * 1024)).toBe("48 MB");
    expect(formatSize(3.25 * 1024 ** 3)).toBe("3.3 GB");
    const now = Date.parse("2026-11-22T12:00:00Z");
    expect(formatDate("2026-11-22T11:59:30Z", now)).toBe("just now");
    expect(formatDate("2026-11-22T11:00:00Z", now)).toBe("1 h ago");
    expect(formatDate("2026-11-21T08:00:00Z", now)).toBe("yesterday");
    expect(formatDate("2026-11-02T08:00:00Z", now)).toMatch(/^2 Nov$/);
    expect(formatDate("2025-03-02T08:00:00Z", now)).toMatch(/2025$/);
    expect(formatDate("nope", now)).toBe("");
  });

  it("badges: final ✓, vNN, variant, unclassified", () => {
    const asset = { version: 7, final: false, variant: null, sidecar: null } as unknown as FileEntry["asset"];
    expect(badgeOf(entry({ asset }))).toEqual({ text: "v07", tone: "version" });
    expect(badgeOf(entry({ asset: { ...asset!, variant: "b" } }))?.text).toBe("v07 · b");
    expect(badgeOf(entry({ asset: { ...asset!, final: true, version: null } }))).toEqual({ text: "final ✓", tone: "final" });
    expect(badgeOf(entry({ class: "unclassified" }))?.tone).toBe("warn");
    expect(badgeOf(entry({ type: "dir" }))).toBeNull();
    expect(badgeOf(entry({}))).toBeNull();
  });

  it("the four fixed accesses in order; active access follows the folder", () => {
    expect(mainShortcuts(SHORTCUTS).map((s) => s.key)).toEqual(["final", "deliveries", "raw", "context"]);
    expect(activeShortcut("entregas/anteriores", SHORTCUTS)).toBe("deliveries");
    expect(activeShortcut("final", SHORTCUTS)).toBe("final");
    expect(activeShortcut("", SHORTCUTS)).toBeNull();
    expect(activeShortcut("rawish", SHORTCUTS)).toBeNull();
  });

  it("breadcrumbs and parent", () => {
    expect(breadcrumbs("", "proj")).toEqual([{ label: "proj", dir: "" }]);
    expect(breadcrumbs("entregas/anteriores", "proj")).toEqual([
      { label: "proj", dir: "" },
      { label: "entregas", dir: "entregas" },
      { label: "anteriores", dir: "entregas/anteriores" },
    ]);
    expect(parentDir("entregas/anteriores")).toBe("entregas");
    expect(parentDir("entregas")).toBe("");
  });

  it("the workshop folder is folded out of the root listing only", () => {
    const rows = [entry({ name: "edit", path: "edit", type: "dir" }), entry({ name: "raw", path: "raw", type: "dir" })];
    expect(splitWorkshop(rows, "", SHORTCUTS[4]).map((e) => e.name)).toEqual(["raw"]);
    expect(splitWorkshop(rows, "raw", SHORTCUTS[4])).toHaveLength(2);
  });
});

describe("preview", () => {
  it("video, inline images, audio and small text preview; svg/html/xml/js, heic, pdf and big text do not", () => {
    expect(previewKind(entry({ name: "a.mp4", media: "video" }))).toBe("video");
    expect(previewKind(entry({ name: "a.png", media: "image" }))).toBe("image");
    expect(previewKind(entry({ name: "a.HEIC", media: "image" }))).toBe("none");
    expect(previewKind(entry({ name: "a.m4a", media: "audio" }))).toBe("audio");
    expect(previewKind(entry({ name: "a.md", media: "text", size: TEXT_PREVIEW_MAX }))).toBe("text");
    expect(previewKind(entry({ name: "a.srt", media: "subtitle", size: 10 }))).toBe("text");
    expect(previewKind(entry({ name: "a.txt", media: "text", size: TEXT_PREVIEW_MAX + 1 }))).toBe("none");
    for (const n of ["a.svg", "a.html", "a.htm", "a.xml", "a.js"]) expect(previewKind(entry({ name: n, media: "other" })), n).toBe("none");
    expect(previewKind(entry({ name: "a.pdf", media: "pdf" }))).toBe("none");
    expect(previewKind(entry({ type: "dir" }))).toBe("none");
  });

  it("media types for the share sheet", () => {
    expect(mimeOf("a.MP4")).toBe("video/mp4");
    expect(mimeOf("a.mov")).toBe("video/quicktime");
    expect(mimeOf("a.jpg")).toBe("image/jpeg");
    expect(mimeOf("a.zip")).toBe("application/octet-stream");
  });
});

describe("save to phone", () => {
  const sharing = (impl: ShareNavigator["share"], can = true): ShareNavigator => ({ canShare: () => can, share: impl });

  it("detects file sharing; no API or a throwing canShare means no", () => {
    expect(canShareFileType(undefined, "a.mp4", makeFile)).toBe(false);
    expect(canShareFileType({}, "a.mp4", makeFile)).toBe(false);
    expect(canShareFileType({ canShare: () => true }, "a.mp4", makeFile)).toBe(false); // no share()
    let seen: string | undefined;
    expect(canShareFileType({ canShare: (d) => ((seen = d.files[0].type), true), share: async () => {} }, "a.mov", makeFile)).toBe(true);
    expect(seen).toBe("video/quicktime");
    expect(canShareFileType({ canShare: () => { throw new Error("x"); }, share: async () => {} }, "a.mp4", makeFile)).toBe(false);
  });

  it("route: share on a phone that can share files, media only, not huge; otherwise download", () => {
    const phone = { coarse: true, canShareFiles: true };
    expect(saveRoute(entry({ media: "video" }), phone)).toBe("share");
    expect(saveRoute(entry({ media: "image" }), phone)).toBe("share");
    expect(saveRoute(entry({ media: "text" }), phone)).toBe("download");
    expect(saveRoute(entry({ media: "video", size: SHARE_MAX_BYTES + 1 }), phone)).toBe("download");
    expect(saveRoute(entry({ media: "video" }), { coarse: true, canShareFiles: false })).toBe("download");
    expect(saveRoute(entry({ media: "video" }), { coarse: false, canShareFiles: true })).toBe("download");
    expect(offersSaveToPhone(entry({ media: "video" }), { coarse: true, canShareFiles: false })).toBe(true); // falls back
    expect(offersSaveToPhone(entry({ media: "video" }), { coarse: false, canShareFiles: true })).toBe(false);
    expect(offersSaveToPhone(entry({ media: "pdf" }), phone)).toBe(false);
  });

  it("shareFile maps the share sheet's outcomes", async () => {
    const f = makeFile("a.mp4", "video/mp4");
    const err = (name: string) => async () => {
      throw Object.assign(new Error(name), { name });
    };
    let shared: { files: File[]; title?: string } | null = null;
    expect(await shareFile(sharing(async (d) => void (shared = d)), f)).toBe("shared");
    expect(shared!.files[0]).toBe(f);
    expect(shared!.title).toBe("a.mp4");
    expect(await shareFile(sharing(err("AbortError")), f)).toBe("cancelled");
    expect(await shareFile(sharing(err("NotAllowedError")), f)).toBe("needs-gesture");
    expect(await shareFile(sharing(err("DataError")), f)).toBe("failed");
    expect(await shareFile(sharing(async () => {}, false), f)).toBe("unsupported");
    expect(await shareFile(undefined, f)).toBe("unsupported");
  });
});

describe("pieceChips (BL-090)", () => {
  const shortcuts: FilesShortcut[] = [
    { key: "final", dir: "final", exists: true, pieces: [{ id: "reel-1-hook", dir: "final/reel-1-hook" }] },
    { key: "deliveries", dir: "entregas", exists: true, pieces: [{ id: "reel-1-hook", dir: "entregas/reel-1-hook" }, { id: "yt", dir: "entregas/yt" }] },
    { key: "raw", dir: "raw", exists: true },
  ];
  it("shows the pieces of the active access, the current one marked (also inside anteriores/)", () => {
    expect(pieceChips("entregas", shortcuts)).toEqual([
      { id: "reel-1-hook", dir: "entregas/reel-1-hook", current: false },
      { id: "yt", dir: "entregas/yt", current: false },
    ]);
    expect(pieceChips("entregas/yt/anteriores", shortcuts).find((c) => c.current)?.id).toBe("yt");
    expect(pieceChips("final/reel-1-hook", shortcuts)).toEqual([{ id: "reel-1-hook", dir: "final/reel-1-hook", current: true }]);
  });
  it("nothing outside Final / In review, or without pieces", () => {
    expect(pieceChips("raw", shortcuts)).toEqual([]);
    expect(pieceChips("", shortcuts)).toEqual([]);
    expect(pieceChips("entregas", undefined)).toEqual([]);
    expect(pieceChips("final", [{ key: "final", dir: "final", exists: true }])).toEqual([]);
  });
});
