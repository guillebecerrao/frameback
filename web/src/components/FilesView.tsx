/**
 * Files section of a project (EP-006 §7, BL-048): fixed accesses (Final · In review · Raw · Context), "Unclassified",
 * a browsable tree with breadcrumbs, the agent workshop folded, inline preview and download — and, on the phone,
 * "Save to phone" through the share sheet (iOS: "Save Video" to Photos), falling back to a normal download.
 *
 * Self-contained: it takes the project path, the principal and (optionally) a controlled directory; the project frame
 * (AppShell, BL-046) mounts it as the Files section at `/p/<path>/files/<sub…>`.
 * Names and text are rendered as text (React escapes); nothing here uses dangerouslySetInnerHTML.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { FileEntry, FilesListResponse, FilesSort, Principal } from "@core/api";
import { api, ApiError } from "../api/client";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { usePhoneLayout } from "../hooks/usePhoneLayout";
import { COARSE_QUERY, MOBILE_QUERY } from "../lib/layout";
import {
  SHORTCUT_LABELS,
  activeShortcut,
  badgeOf,
  breadcrumbs,
  canShareFileType,
  fetchWithProgress,
  fileUrl,
  formatDate,
  formatSize,
  mainShortcuts,
  pieceChips,
  mimeOf,
  offersSaveToPhone,
  parentDir,
  previewKind,
  saveRoute,
  shareFile,
  splitWorkshop,
  typeLabel,
  workshopShortcut,
  type ShareNavigator,
} from "../lib/files";
import { ArchiveButton } from "./Archive";
import { UploadQueue } from "./UploadQueue";
import { ContextPanel } from "./ContextPanel";
import { ChevronIcon, CloseIcon, FrameNextIcon, FramePrevIcon } from "./icons";
import { ApproveFinalDialog, useSeen, TEMPLATE_REQUIRED, TEMPLATE_REQUIRED_HINT } from "./ApproveFinalDialog";

export interface FilesViewProps {
  /** project path, relative to the projects root */
  projectPath: string;
  /** reviewers never see Files (the server answers 403 anyway) */
  principal?: Principal;
  /** controlled directory (relative to the project); omit to let the view keep its own */
  dir?: string;
  onDirChange?: (dir: string) => void;
  /** "‹ Projects" back link (the frame or the temporary entry decides where it goes) */
  onBack?: () => void;
  /** BL-086: "Open in review" on a reviewable video (`entry.reviewable`); the frame opens it and goes to the editor */
  onOpenReview?: (file: string, rid: string | null) => Promise<void>;
}

interface Listing {
  dir: string;
  sort: FilesSort;
  entries: FileEntry[];
  cursor: string | null;
  total: number;
  shortcuts: FilesListResponse["shortcuts"];
}

const makeFile = (name: string, type: string) => new File([], name, { type });

function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 403 && e.code === "forbidden") return "Files are only available to the project owner.";
    if (e.status === 403) return "This location is outside the project.";
    if (e.status === 404 && e.code === "no_root") return "No projects root is configured. Start Frameback with `frameback serve --root <dir>`.";
    if (e.status === 404) return "Not found. It may have been moved or deleted.";
    return e.message;
  }
  return (e as Error)?.message ?? "Something went wrong.";
}

export function FilesView({ projectPath, principal, dir: dirProp, onDirChange, onBack, onOpenReview }: FilesViewProps) {
  const [dirState, setDirState] = useState(dirProp ?? "");
  const dir = dirProp ?? dirState;
  /** the "Unclassified" access: files in the showcase folders whose names break the convention (not a folder) */
  const [inUnclassified, setInUnclassified] = useState(false);
  const go = useCallback(
    (d: string) => {
      setInUnclassified(false);
      if (dirProp === undefined) setDirState(d);
      onDirChange?.(d);
    },
    [dirProp, onDirChange],
  );

  const coarse = useMediaQuery(COARSE_QUERY);
  const narrow = useMediaQuery(MOBILE_QUERY);
  const { landscape } = usePhoneLayout();
  const phone = coarse && (narrow || landscape);
  const canShareFiles = useMemo(() => typeof navigator !== "undefined" && canShareFileType(navigator as ShareNavigator, "clip.mp4", makeFile), []);

  const [sort, setSort] = useState<FilesSort>("name");
  const [listing, setListing] = useState<Listing | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [project, setProject] = useState<{ name: string; unclassified: FileEntry[]; template?: "v1" | "none" } | null>(null);
  const [selected, setSelected] = useState<FileEntry | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const firstDir = useRef(true);
  /** bumped when an upload finishes (BL-050) or after "Approve as final" (BL-051): the listing and project facts reload */
  const [reload, setReload] = useState(0);
  /** BL-068: the "Add context" sheet (notes, links, voice, files → contexto/) */
  const [addingContext, setAddingContext] = useState(false);

  // project facts: display name and the unclassified files (for the "Unclassified" access)
  useEffect(() => {
    if (principal === "reviewer") return;
    let live = true;
    api.project(projectPath).then(
      (d) => live && setProject({ name: d.project.name, unclassified: d.unclassified, template: d.project.template }),
      () => live && setProject({ name: projectPath.split("/").pop() ?? projectPath, unclassified: [] }),
    );
    return () => {
      live = false;
    };
  }, [projectPath, principal, reload]);

  // directory listing (first page); the unclassified pseudo-dir needs no request
  useEffect(() => {
    if (principal === "reviewer") return;
    let live = true;
    setLoading(true);
    setError(null);
    api.projectFiles(projectPath, dir, { sort }).then(
      (b) => {
        if (!live) return;
        setListing({ dir: b.dir, sort, entries: b.entries, cursor: b.cursor, total: b.total ?? b.entries.length, shortcuts: b.shortcuts ?? listing?.shortcuts });
        setLoading(false);
      },
      (e) => {
        if (!live) return;
        setError(errorText(e));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectPath, dir, sort, principal, reload]);

  // focus the heading when the folder changes (not on first load: the frame owns the section focus)
  useEffect(() => {
    if (firstDir.current) return void (firstDir.current = false);
    headingRef.current?.focus({ preventScroll: true });
  }, [dir, inUnclassified]);

  const loadMore = async () => {
    if (!listing?.cursor) return;
    setLoading(true);
    try {
      const b = await api.projectFiles(projectPath, listing.dir, { sort: listing.sort, cursor: listing.cursor });
      setListing({ ...listing, entries: [...listing.entries, ...b.entries], cursor: b.cursor });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  };

  if (principal === "reviewer") {
    return (
      <div className="files files--denied">
        <p>Files are only available to the project owner.</p>
      </div>
    );
  }

  const shortcuts = listing?.shortcuts;
  const rootLabel = project?.name ?? projectPath.split("/").pop() ?? "Project";
  const active = inUnclassified ? "unclassified" : activeShortcut(dir, shortcuts);
  const workshop = workshopShortcut(shortcuts);
  const entries = inUnclassified ? project?.unclassified ?? [] : listing && listing.dir === dir ? splitWorkshop(listing.entries, dir, workshop) : [];
  const crumbs = inUnclassified ? [{ label: rootLabel, dir: "" }, { label: "Unclassified", dir: "\u0000" }] : breadcrumbs(dir, rootLabel);
  const files = entries.filter((e) => e.type === "file");
  const selIndex = selected ? files.findIndex((f) => f.path === selected.path) : -1;
  const env = { coarse, canShareFiles };
  const contextDir = shortcuts?.find((s) => s.key === "context")?.dir ?? "contexto";
  const inContext = !inUnclassified && (dir === contextDir || dir.startsWith(`${contextDir}/`));
  const addContextButton = (
    <button type="button" className={inContext ? "files-btn files-btn--primary upq-pick ctx-open" : "files-btn upq-pick ctx-open"} onClick={() => setAddingContext(true)}>
      Add context
    </button>
  );

  const cls = ["files", phone ? "files--phone" : "files--desk", phone && landscape ? "files--landscape" : "", selected && !phone ? "files--split" : ""].filter(Boolean).join(" ");

  return (
    <div className={cls}>
      <div className="files-main">
        <header className="files-head">
          {onBack && (
            <button type="button" className="files-back" onClick={onBack}>
              ‹ Projects
            </button>
          )}
          <div className="files-title">
            <span className="files-project" title={projectPath}>{rootLabel}</span>
            <h2 ref={headingRef} tabIndex={-1}>Files</h2>
          </div>
          <div className="files-sort" role="group" aria-label="Sort">
            {(["name", "date"] as const).map((s) => (
              <button key={s} type="button" aria-pressed={sort === s} onClick={() => setSort(s)} disabled={inUnclassified}>
                {s === "name" ? "Name" : "Date"}
              </button>
            ))}
          </div>
        </header>

        <nav className="files-shortcuts" aria-label="Quick access">
          {mainShortcuts(shortcuts).map((s) => (
            <button key={s.key} type="button" className="files-chip" aria-current={active === s.key ? "page" : undefined} disabled={!s.exists} onClick={() => go(s.dir)} title={s.exists ? `${s.dir}/` : `${s.dir}/ does not exist yet`}>
              {SHORTCUT_LABELS[s.key]}
            </button>
          ))}
          <button type="button" className="files-chip files-chip--warn" aria-current={inUnclassified ? "page" : undefined} onClick={() => { setInUnclassified(true); setSelected(null); }}>
            Unclassified{project ? ` (${project.unclassified.length})` : ""}
          </button>
        </nav>

        {!inUnclassified && pieceChips(dir, shortcuts).length > 0 && (
          <nav className="files-shortcuts files-pieces" aria-label="Pieces">
            {pieceChips(dir, shortcuts).map((p) => (
              <button key={p.dir} type="button" className="files-chip files-chip--piece" aria-current={p.current ? "page" : undefined} onClick={() => go(p.dir)} title={`${p.dir}/`}>
                {p.id}
              </button>
            ))}
          </nav>
        )}

        <nav className="files-crumbs" aria-label="Folder">
          {crumbs.map((c, i) => (
            <span key={c.dir || "/"} className="files-crumb">
              {i > 0 && <span className="files-crumb-sep" aria-hidden>›</span>}
              {i === crumbs.length - 1 ? (
                <span aria-current="location">{c.label}</span>
              ) : (
                <button type="button" onClick={() => go(c.dir)}>{c.label}</button>
              )}
            </span>
          ))}
        </nav>

        <UploadQueue projectPath={projectPath} principal={principal} onUploaded={() => setReload((n) => n + 1)} actions={addContextButton} lead={inContext} />

        <div className="files-scroll">
          {error && (
            <div className="files-empty" role="alert">
              <p>{error}</p>
              {(dir !== "" || inUnclassified) && <button type="button" onClick={() => go("")}>Back to the project</button>}
            </div>
          )}
          {!error && !inUnclassified && loading && !listing && <p className="files-empty muted">Loading…</p>}
          {!error && entries.length === 0 && !(loading && !listing) && (
            <p className="files-empty muted">
              {inUnclassified ? "Every file follows the naming convention." : inContext ? "No context yet. Add a note, links, a voice note or a PDF for the agent." : "This folder is empty."}
            </p>
          )}
          {!error && entries.length > 0 && (
            <ul className="files-list">
              {!inUnclassified && dir !== "" && (
                <li>
                  <button type="button" className="files-row files-row--up" onClick={() => go(parentDir(dir))}>
                    <span className="files-icon" aria-hidden>↰</span>
                    <span className="files-name">..</span>
                  </button>
                </li>
              )}
              {entries.map((e) => (
                <EntryRow key={e.path} entry={e} selected={selected?.path === e.path} showPath={inUnclassified} onOpen={() => (e.type === "dir" ? go(e.path) : setSelected(e))} />
              ))}
            </ul>
          )}
          {!error && listing?.cursor && listing.dir === dir && (
            <button type="button" className="files-more" onClick={loadMore} disabled={loading}>
              {loading ? "Loading…" : `Load more (${listing.entries.length} of ${listing.total})`}
            </button>
          )}
          {!error && dir === "" && workshop?.exists && <WorkshopSection projectPath={projectPath} dir={workshop.dir} onOpenDir={go} onOpenFile={setSelected} />}
          {!error && dir === "" && !inUnclassified && <ArchiveButton projectPath={projectPath} />}
        </div>
      </div>

      {addingContext && (
        <ContextPanel
          projectPath={projectPath}
          folder={contextDir}
          onClose={() => setAddingContext(false)}
          onAdded={(w) => {
            setReload((n) => n + 1);
            if (w.kind !== "upload" && !inContext) go(contextDir);
          }}
        />
      )}

      {selected && (
        <Preview
          key={selected.path}
          projectPath={projectPath}
          entry={selected}
          phone={phone}
          landscape={phone && landscape}
          env={env}
          template={project?.template}
          onApproved={() => setReload((n) => n + 1)}
          onClose={() => setSelected(null)}
          onOpenReview={onOpenReview}
          onPrev={selIndex > 0 ? () => setSelected(files[selIndex - 1]) : undefined}
          onNext={selIndex >= 0 && selIndex < files.length - 1 ? () => setSelected(files[selIndex + 1]) : undefined}
        />
      )}
    </div>
  );
}

// -------------------------------------------------------------------- rows ----

function EntryRow({ entry: e, selected, showPath, onOpen }: { entry: FileEntry; selected: boolean; showPath?: boolean; onOpen: () => void }) {
  const badge = badgeOf(e);
  const meta = e.type === "dir" ? "Folder" : [formatSize(e.size), formatDate(e.mtime)].filter(Boolean).join(" · ");
  return (
    <li>
      <button type="button" className="files-row" aria-current={selected ? "true" : undefined} onClick={onOpen} title={e.reason ? `${e.name} — ${e.reason}` : e.name}>
        <span className={`files-icon files-icon--${e.type === "dir" ? "dir" : e.media}`} aria-hidden>{iconFor(e)}</span>
        <span className="files-text">
          <span className="files-name">{e.name}</span>
          <span className="files-meta">
            {showPath ? <span className="files-path">{e.path}</span> : null}
            <span>{meta}</span>
            {e.type !== "dir" && <span className="files-type">{typeLabel(e)}</span>}
          </span>
        </span>
        {badge && <span className={`files-badge files-badge--${badge.tone}`}>{badge.text}</span>}
        {e.type === "dir" && <span className="files-go" aria-hidden><FrameNextIcon /></span>}
      </button>
    </li>
  );
}

function iconFor(e: FileEntry): string {
  if (e.type === "dir") return "▰";
  switch (e.media) {
    case "video": return "▶";
    case "image": return "◩";
    case "audio": return "♪";
    case "text": case "subtitle": return "≡";
    case "pdf": return "⎙";
    default: return "◇";
  }
}

/** `edit/`, folded: the agent's workshop is there but out of the way. Opening it lists its first level inline. */
function WorkshopSection({ projectPath, dir, onOpenDir, onOpenFile }: { projectPath: string; dir: string; onOpenDir: (d: string) => void; onOpenFile: (e: FileEntry) => void }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<FilesListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open || items) return;
    api.projectFiles(projectPath, dir).then(setItems, (e) => setError(errorText(e)));
  }, [open, items, projectPath, dir]);
  return (
    <section className="files-workshop">
      <button type="button" className="files-workshop-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <span className={open ? "files-caret files-caret--open" : "files-caret"} aria-hidden><ChevronIcon /></span>
        Agent workshop <span className="muted">({dir}/)</span>
      </button>
      {open && (
        <div className="files-workshop-body">
          {error && <p className="files-empty">{error}</p>}
          {!error && !items && <p className="files-empty muted">Loading…</p>}
          {items && (
            <ul className="files-list">
              {items.entries.map((e) => (
                <EntryRow key={e.path} entry={e} selected={false} onOpen={() => (e.type === "dir" ? onOpenDir(e.path) : onOpenFile(e))} />
              ))}
            </ul>
          )}
          {items?.cursor && <button type="button" className="files-more" onClick={() => onOpenDir(dir)}>Open the whole folder ({items.total})</button>}
        </div>
      )}
    </section>
  );
}

// ----------------------------------------------------------------- preview ----

export interface PreviewProps {
  projectPath: string;
  entry: FileEntry;
  phone: boolean;
  landscape: boolean;
  env: { coarse: boolean; canShareFiles: boolean };
  /** BL-051: the project's template (approving as final needs `v1`) */
  template?: "v1" | "none";
  onApproved?: () => void;
  onClose: () => void;
  onOpenReview?: (file: string, rid: string | null) => Promise<void>;
  onPrev?: () => void;
  onNext?: () => void;
  /** BL-089: the file's own URLs (an agent attachment is served by the review, not by Files) */
  src?: string;
  downloadUrl?: string;
  /** BL-089: extra content under the actions (e.g. "Reply to the agent about this file") */
  extra?: ReactNode;
  /** BL-089: label of the close button (back to where the preview was opened from) */
  closeLabel?: string;
}

/** A current or previous versioned file (not a sidecar) can be approved as final. */
const approvable = (e: FileEntry) =>
  e.type === "file" && (e.class === "current" || e.class === "previous") && !!e.asset && !e.asset.sidecar && !e.asset.final && e.asset.version != null;

/** The preview pane of a file (Files, and the attachments of agent replies, BL-089). */
export function Preview({ projectPath, entry, phone, landscape, env, template, onApproved, onClose, onOpenReview, onPrev, onNext, src: srcOverride, downloadUrl, extra, closeLabel }: PreviewProps) {
  const [approving, setApproving] = useState(false);
  const kind = previewKind(entry);
  const seen = useSeen(projectPath, entry.path, kind === "video" && approvable(entry) && template === "v1");
  const src = srcOverride ?? fileUrl(projectPath, entry);
  const download = downloadUrl ?? fileUrl(projectPath, entry, { download: true });
  const closeRef = useRef<HTMLButtonElement>(null);
  const [reviewState, setReviewState] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const canReview = !!onOpenReview && entry.type === "file" && !!entry.reviewable;
  const openInReview = () => {
    if (!onOpenReview || reviewState.busy) return;
    setReviewState({ busy: true, error: null });
    onOpenReview(entry.path, entry.rid ?? null).then(
      () => setReviewState({ busy: false, error: null }),
      (e) => setReviewState({ busy: false, error: errorText(e) }),
    );
  };

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if ((ev.target as HTMLElement)?.tagName === "VIDEO" && (ev.key === "ArrowLeft" || ev.key === "ArrowRight")) return;
      if (ev.key === "Escape") onClose();
      else if (ev.key === "ArrowLeft" && onPrev) onPrev();
      else if (ev.key === "ArrowRight" && onNext) onNext();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, onPrev, onNext]);
  useEffect(() => {
    if (phone) closeRef.current?.focus({ preventScroll: true });
  }, [phone]);

  const badge = badgeOf(entry);
  const cls = ["files-preview", phone ? "files-preview--sheet" : "files-preview--pane", landscape ? "files-preview--landscape" : ""].filter(Boolean).join(" ");
  return (
    <aside className={cls} role={phone ? "dialog" : "complementary"} aria-modal={phone ? true : undefined} aria-label={`Preview of ${entry.name}`}>
      <div className="files-preview-bar">
        <button ref={closeRef} type="button" className="files-icon-btn" onClick={onClose} aria-label={closeLabel ?? "Close preview"} title={closeLabel}><CloseIcon /></button>
        <span className="files-preview-name" title={entry.name}>{entry.name}</span>
        <button type="button" className="files-icon-btn" onClick={onPrev} disabled={!onPrev} aria-label="Previous file"><FramePrevIcon /></button>
        <button type="button" className="files-icon-btn" onClick={onNext} disabled={!onNext} aria-label="Next file"><FrameNextIcon /></button>
      </div>
      <div className="files-preview-media">
        {kind === "video" && <video key={src} src={src} controls playsInline preload="metadata" />}
        {kind === "image" && <img src={src} alt={entry.name} />}
        {kind === "audio" && <audio src={src} controls preload="metadata" />}
        {kind === "text" && <TextPreview src={src} />}
        {kind === "none" && (
          <div className="files-nopreview">
            <span className="files-icon files-icon--big" aria-hidden>{iconFor(entry)}</span>
            <p>No preview for this type. Download it to open it.</p>
          </div>
        )}
      </div>
      <div className="files-preview-info">
        <dl className="files-facts">
          <div><dt>Type</dt><dd>{typeLabel(entry)}</dd></div>
          <div><dt>Size</dt><dd>{formatSize(entry.size) || "—"}</dd></div>
          <div><dt>Modified</dt><dd>{entry.mtime ? new Date(entry.mtime).toLocaleString() : "—"}</dd></div>
          {badge && <div><dt>Status</dt><dd><span className={`files-badge files-badge--${badge.tone}`}>{badge.text}</span></dd></div>}
          {entry.reason && <div><dt>Name</dt><dd className="files-reason">{entry.reason}</dd></div>}
        </dl>
        <div className="files-actions">
          {canReview && (
            <button type="button" className="files-btn files-btn--primary" onClick={openInReview} disabled={reviewState.busy} aria-busy={reviewState.busy || undefined}>
              <span className="files-btn-label">{reviewState.busy ? "Opening…" : "Open in review"}</span>
            </button>
          )}
          {offersSaveToPhone(entry, env) && <SaveToPhone projectPath={projectPath} entry={entry} env={env} downloadUrl={download} />}
          <a className={offersSaveToPhone(entry, env) || canReview ? "files-btn" : "files-btn files-btn--primary"} href={download} download={entry.name}>
            Download
          </a>
          {approvable(entry) && (
            <button type="button" className="files-btn files-btn--final" disabled={template !== "v1"} onClick={() => setApproving(true)} title={template === "v1" ? "Copy this version to the project's final folder" : TEMPLATE_REQUIRED_HINT}>
              Approve as final
            </button>
          )}
          {reviewState.error && <span className="files-hint files-hint--error" role="alert">{reviewState.error}</span>}
        </div>
        {approvable(entry) && template === "none" && <p className="files-hint files-hint--muted">{TEMPLATE_REQUIRED_HINT}</p>}
        {extra}
      </div>
      {approving && <ApproveFinalDialog projectPath={projectPath} file={entry.path} seen={seen} onClose={() => setApproving(false)} onApproved={onApproved} />}
    </aside>
  );
}

function TextPreview({ src }: { src: string }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    fetch(src)
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`could not load the file (${r.status})`))))
      .then((t) => live && setText(t), (e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [src]);
  if (error) return <p className="files-empty">{error}</p>;
  if (text === null) return <p className="files-empty muted">Loading…</p>;
  return <pre className="files-text-preview">{text}</pre>;
}

type SaveState =
  | { s: "idle" }
  | { s: "fetching"; progress: number | null }
  | { s: "ready"; file: File }
  | { s: "done" }
  | { s: "error"; message: string };

/**
 * "Save to phone": downloads the file into memory, then opens the share sheet with it (iOS lists "Save Video" /
 * "Save Image", which goes to Photos). iOS drops the tap's user activation during a long download; then the button
 * turns into "Save now" and the next tap opens the sheet with the file already in memory. Where files cannot be
 * shared, it is a normal download.
 */
export function SaveToPhone({ entry, env, downloadUrl }: { projectPath: string; entry: FileEntry; env: { coarse: boolean; canShareFiles: boolean }; downloadUrl: string }) {
  const [state, setState] = useState<SaveState>({ s: "idle" });
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  const route = saveRoute(entry, env);
  const nav = navigator as ShareNavigator;

  const fallback = () => {
    const a = document.createElement("a");
    a.href = downloadUrl;
    a.download = entry.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const share = async (file: File) => {
    const out = await shareFile(nav, file);
    if (out === "shared") setState({ s: "done" });
    else if (out === "cancelled" || out === "needs-gesture") setState({ s: "ready", file });
    else if (out === "unsupported") {
      setState({ s: "idle" });
      fallback();
    } else setState({ s: "error", message: "Could not open the share sheet. Use Download instead." });
  };

  const onClick = async () => {
    if (route === "download") return fallback();
    if (state.s === "ready") return void share(state.file);
    if (state.s === "fetching") {
      abort.current?.abort();
      return setState({ s: "idle" });
    }
    const ctl = new AbortController();
    abort.current = ctl;
    setState({ s: "fetching", progress: 0 });
    try {
      const blob = await fetchWithProgress(downloadUrl, (p) => setState({ s: "fetching", progress: p }), ctl.signal);
      const file = new File([blob], entry.name, { type: mimeOf(entry.name), lastModified: entry.mtime ? Date.parse(entry.mtime) : Date.now() });
      await share(file);
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      setState({ s: "error", message: (e as Error).message });
    }
  };

  const label =
    state.s === "fetching"
      ? `Preparing… ${state.progress == null ? "" : `${Math.round(state.progress * 100)}%`} (tap to cancel)`
      : state.s === "ready"
        ? "Save now"
        : state.s === "done"
          ? "Saved ✓ — save again"
          : "Save to phone";
  return (
    <>
      <button type="button" className="files-btn files-btn--primary" onClick={onClick} aria-live="polite">
        {state.s === "fetching" && state.progress != null && <span className="files-progress" style={{ width: `${Math.round(state.progress * 100)}%` }} aria-hidden />}
        <span className="files-btn-label">{label}</span>
      </button>
      {state.s === "ready" && <p className="files-hint">The file is ready. Tap “Save now”, then choose “Save Video” (or “Save Image”).</p>}
      {state.s === "error" && <p className="files-hint files-hint--error" role="alert">{state.message}</p>}
      {route === "download" && env.coarse && !env.canShareFiles && <p className="files-hint">This browser cannot hand files to the share sheet; it downloads instead.</p>}
    </>
  );
}
