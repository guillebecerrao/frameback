/**
 * Publish section: the publishing package of each piece (BL-061, EP-004 P5; SPEC §4). Guillermo publishes himself,
 * from his phone: one place that shows what is ready — final video, subtitles, thumb, covers, post text per platform —
 * with a status per element (✓ final · ◐ in process · — not produced), and hands each file over: Download, "Save to
 * phone" (Web Share with the file, BL-048), Copy per platform block, and "Download package" (a store zip of the
 * piece's finals). "Approve as final" reuses BL-051 (the variant letter is dropped in final/<piece>/).
 *
 *   /p/<path>/publish            → every piece: its strip + a link to its package
 *   /p/<path>/publish/<piece>    → the package of one piece
 *
 * Names and text are rendered as text nodes (never HTML). Owner / local only: the reviewer never gets the frame.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { PackageElement, PackageResponse, PiecePackage } from "@core/api";
import { NOT_FINAL } from "@core/board";
import type { PostBlock } from "@core/post";
import { api, ApiError } from "../api/client";
import { useToasts } from "../hooks/useToasts";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { canShareFileType, fileUrl, formatSize, type ShareNavigator } from "../lib/files";
import { COARSE_QUERY } from "../lib/layout";
import { blockCount, blockTitle } from "../lib/postReview";
import { formatRoute, navigate, onLinkClick } from "../lib/routes";
import {
  ELEMENT_LABELS,
  asFileEntry,
  canApprove,
  chipTarget,
  finalCount,
  isReopened,
  packageZipUrl,
  CHOSEN_LABEL,
  chosenAfterText,
  statusGlyph,
  statusLong,
  statusText,
} from "../lib/publishPackage";
import { REOPENED, stillFinal } from "../lib/finalState";
import { ApproveFinalDialog, TEMPLATE_REQUIRED_HINT } from "./ApproveFinalDialog";
import { SaveToPhone } from "./FilesView";
import { copyText } from "./PostReview";
import { isImageArtifact } from "../lib/coverReview";
import { coversHref } from "./CoverReviewList";
import { PublishPanel } from "./PublishStatus";
import { PostEditor, usePostText } from "./PostEditor";
import { versionLabel } from "../lib/postEdit";
import { AskAgent, useAsks, type Asks } from "./AskAgent";
import { useFrame } from "./AppShell";
import { FreeSpaceCard } from "./FreeSpace";
import { isAskArtifact } from "../lib/askAgent";
import { coverInvitation, coverLabel, noCoverForRatio, queuedInvitation } from "../lib/videoCover";
import "./PublishPackage.css";

const makeFile = (name: string, type: string) => new File([], name, { type });

function useShareEnv() {
  const coarse = useMediaQuery(COARSE_QUERY);
  const canShareFiles = useMemo(() => typeof navigator !== "undefined" && canShareFileType(navigator as ShareNavigator, "clip.mp4", makeFile), []);
  return { coarse, canShareFiles };
}

function usePackage(projectPath: string, piece: string | null) {
  const [data, setData] = useState<PackageResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let live = true;
    setError(null);
    api.publishPackage(projectPath, piece).then(
      (d) => live && setData(d),
      (e) => live && setError(e instanceof ApiError && e.status === 404 ? "This piece does not exist in the project." : (e as Error).message),
    );
    return () => { live = false; };
  }, [projectPath, piece, tick]);
  return { data, error, reload: useCallback(() => setTick((t) => t + 1), []) };
}

/** Opens what a chip leads to (the review of the current version, or a Files folder). */
async function openTarget(projectPath: string, pkg: PiecePackage, e: PackageElement, layout: PackageResponse["layout"]) {
  const t = chipTarget(pkg, e, layout);
  if (t.kind === "files") return navigate(formatRoute(projectPath, "files", t.dir ? t.dir.split("/") : []));
  const rid = t.rid ?? (await api.openReview({ path: projectPath, file: t.file })).rid;
  // BL-059: covers and thumbnails open in their side-by-side view inside Publish (`/publish/<piece>/covers?r=`)
  if (isImageArtifact(e.key)) return navigate(coversHref(projectPath, pkg.piece, rid));
  navigate(`${formatRoute(projectPath, "review")}?r=${encodeURIComponent(rid)}`);
}

// ------------------------------------------------------------------- section ----

export function PublishSection({ projectPath, piece, onBack }: { projectPath: string; piece: string | null; onBack?: () => void }) {
  return piece ? <PackageView projectPath={projectPath} piece={piece} /> : <PieceList projectPath={projectPath} onBack={onBack} />;
}

function PieceList({ projectPath, onBack }: { projectPath: string; onBack?: () => void }) {
  const { data, error } = usePackage(projectPath, null);
  return (
    <div className="page pp-page">
      <div className="pp-head">
        {onBack && <button type="button" className="btn small" onClick={onBack}>‹ Projects</button>}
        <h2>Publish</h2>
      </div>
      <p className="muted pp-lead">What is ready to publish, per piece. Open a piece to download its files or the whole package.</p>
      {error && <p className="pp-error" role="alert">{error}</p>}
      {!data && !error && <p className="muted">Loading…</p>}
      {data && data.pieces.length === 0 && <p className="muted pp-empty">This project has no pieces yet. When the agent delivers a video in entregas/&lt;piece&gt;/ or a cover, thumb or text in entregas/&lt;piece&gt;/publicacion/ it shows up here.</p>}
      <ul className="pp-pieces">
        {data?.pieces.map((p) => {
          const href = formatRoute(projectPath, "publish", [p.piece]);
          const count = finalCount(p);
          return (
            <li key={p.piece} className="pp-piece">
              <a className="pp-piece-link" href={href} onClick={(ev) => onLinkClick(ev, href)}>
                <span className="pp-piece-name">{p.label ?? p.piece}</span>
                {p.label && <span className="pp-piece-id mono">{p.piece}</span>}
                <span className={`pp-count${count.final === count.total ? " all" : ""}`}>{count.text}</span>
                <span className="pp-open" aria-hidden>Open package ›</span>
              </a>
              <PackageStrip projectPath={projectPath} pkg={p} layout={data.layout} />
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// --------------------------------------------------------------------- strip ----

/** `Video ✓ final · Subtitles ✓ · Thumb 16:9 ◐ v03 · Cover 9:16 ✓ · Cover 4:5 — · Text ◐ v02`; each chip opens its viewer. */
export function PackageStrip({ projectPath, pkg, layout }: { projectPath: string; pkg: PiecePackage; layout: PackageResponse["layout"] }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const open = async (e: PackageElement) => {
    setBusy(e.key);
    setError(null);
    try {
      await openTarget(projectPath, pkg, e, layout);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      <ul className="pp-strip" aria-label={`Package of ${pkg.label ?? pkg.piece}`}>
        {pkg.elements.map((e) => (
          <li key={e.key}>
            <button type="button" className={`pp-chip pp-chip--${isReopened(e) ? "reopened" : e.status}`} onClick={() => open(e)} disabled={busy === e.key} title={statusLong(e)} aria-label={`${statusLong(e)}. Open`}>
              <span className="pp-chip-label">{ELEMENT_LABELS[e.key]}</span>
              <span className="pp-chip-glyph" aria-hidden>{statusGlyph(e.status, isReopened(e))}</span>
              <span className="pp-chip-state" aria-hidden>{statusText(e)}</span>
            </button>
          </li>
        ))}
      </ul>
      {error && <p className="pp-error" role="alert">{error}</p>}
    </>
  );
}

// ------------------------------------------------------------------- package ----

function PackageView({ projectPath, piece }: { projectPath: string; piece: string }) {
  const { data, error, reload } = usePackage(projectPath, piece);
  const env = useShareEnv();
  const [approving, setApproving] = useState<string | null>(null);
  const pkg = data?.pieces[0] ?? null;
  const backHref = formatRoute(projectPath, "publish");

  return (
    <div className="page pp-page">
      <div className="pp-head">
        <a className="btn small" href={backHref} onClick={(ev) => onLinkClick(ev, backHref)}>‹ Pieces</a>
        <h2>{pkg?.label ?? piece}</h2>
        {pkg?.label && <span className="pp-piece-id mono">{piece}</span>}
      </div>
      {error && <p className="pp-error" role="alert">{error}</p>}
      {!data && !error && <p className="muted">Loading…</p>}
      {pkg && data && (
        <>
          <PackageStrip projectPath={projectPath} pkg={pkg} layout={data.layout} />
          {pkg.warnings?.map((w) => <p key={w} className="pp-error" role="status">{w}</p>)}
          {/* BL-134: not drawn at all without a publishing connection */}
          <PublishPanel key={pkg.piece} projectPath={projectPath} pkg={pkg} onPackage={reload} />
          <ZipBar projectPath={projectPath} pkg={pkg} env={env} />
          <Cards projectPath={projectPath} pkg={pkg} data={data} env={env} onApprove={(file) => setApproving(file)} onChanged={reload} />
          <FreeSpaceCard projectPath={projectPath} piece={pkg.piece} onChanged={reload} />
          {approving && (
            <ApproveFinalDialog
              projectPath={projectPath}
              file={approving}
              onClose={() => setApproving(null)}
              onApproved={() => reload()}
            />
          )}
        </>
      )}
    </div>
  );
}

/** The element cards of one piece; owns the requests of the project (BL-101) so each card shows its own. */
function Cards({ projectPath, pkg, data, env, onApprove, onChanged }: { projectPath: string; pkg: PiecePackage; data: PackageResponse; env: { coarse: boolean; canShareFiles: boolean }; onApprove: (file: string) => void; onChanged: () => void }) {
  // BL-114: the frame's one shared poll (fast while a request shown here is open); an own poll only outside the frame
  const shared = useFrame()?.requests ?? null;
  const own = useAsks(projectPath, !shared);
  const asks: Asks = shared
    ? { files: shared.data?.requests ?? [], allowed: shared.allowed, reload: shared.reload, listening: shared.data?.listening ?? null, watch: shared.watch, pieces: shared.pieces }
    : own;
  return (
    <div className="pp-cards">
      {pkg.elements.map((e) => (
        <ElementCard key={e.key} projectPath={projectPath} pkg={pkg} layout={data.layout} el={e} env={env} template={data.template} asks={asks} onApprove={onApprove} onChanged={onChanged} />
      ))}
    </div>
  );
}

function ZipBar({ projectPath, pkg, env }: { projectPath: string; pkg: PiecePackage; env: { coarse: boolean; canShareFiles: boolean } }) {
  const disabled = pkg.zip.disabled;
  const bytes = pkg.zip.entries.reduce((n, x) => n + x.size, 0);
  // on a phone that can share files, saving one by one (to Photos) is the main route; the zip stays available
  const phoneFirst = env.coarse && env.canShareFiles;
  return (
    <section className="pp-zip" aria-label="Download package">
      <div className="pp-zip-text">
        <strong>Package</strong>
        <span className="muted">
          {disabled ? disabled : `${pkg.zip.entries.length} final file${pkg.zip.entries.length === 1 ? "" : "s"} · ${formatSize(bytes)} · zip`}
        </span>
        {phoneFirst && !disabled && <span className="muted small">On the phone, “Save to phone” on each file puts videos and images in Photos.</span>}
      </div>
      {disabled ? (
        <button type="button" className="files-btn pp-zip-btn" disabled aria-describedby="pp-zip-why">Download package</button>
      ) : (
        <a className={`files-btn pp-zip-btn${phoneFirst ? "" : " files-btn--primary"}`} href={packageZipUrl(projectPath, pkg.piece)} download={pkg.zip.name}>
          Download package
        </a>
      )}
      {disabled && <span id="pp-zip-why" className="sr-only">{disabled}</span>}
    </section>
  );
}

/**
 * BL-105: which cover the current video carries, and the invitation when another one was accepted. It leads to the video's
 * review (where Process review lives); asking never regenerates anything by itself.
 */
function VideoCover({ projectPath, pkg, cover, review, onChanged }: { projectPath: string; pkg: PiecePackage; cover: NonNullable<PackageElement["cover"]>; review: PackageElement["review"] | null; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const differs = cover.wanted !== null && cover.wanted !== cover.carries;
  if (!cover.artifact) return <div className="pp-cover" data-video-cover><p className="small muted" role="status">{noCoverForRatio(cover.size)}</p></div>;
  const ask = async (basedOn: string | null) => {
    setBusy(true);
    setError(null);
    try {
      await api.setVideoCover({ path: projectPath, piece: pkg.piece, basedOn });
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const goReview = async () => {
    if (!review) return;
    const rid = review.rid ?? (await api.openReview({ path: projectPath, file: review.file })).rid;
    navigate(`${formatRoute(projectPath, "review")}?r=${encodeURIComponent(rid)}`);
  };
  return (
    <div className="pp-cover" data-video-cover>
      <p className="small">Cover this video carries: <strong>{coverLabel(cover.carries)}</strong>{cover.carries ? ` · ${cover.coverFrames} frame${cover.coverFrames === 1 ? "" : "s"}` : ""}</p>
      {cover.queuedProblem && <p className="pp-error" role="alert">{cover.queuedProblem}</p>}
      {cover.queued ? (
        <div className="pp-cover-invite" role="status"><strong>{queuedInvitation(cover.queued.basedOn)}</strong></div>
      ) : cover.pending ? (
        <div className="pp-cover-invite" role="status">
          <strong>{coverInvitation(cover.pending.basedOn)}</strong>
          <button type="button" className="btn small" onClick={goReview} disabled={!review}>Go to Process review</button>
        </div>
      ) : (
        differs && (
          <div className="pp-cover-invite" role="status">
            <strong>{coverInvitation(cover.wanted)}</strong>
            <button type="button" className="btn small" onClick={() => ask(cover.wanted)} disabled={busy}>Add to the video's review</button>
          </div>
        )
      )}
      {(cover.carries || (cover.pending && cover.pending.basedOn)) && cover.pending?.basedOn !== null && (
        <button type="button" className="btn small" onClick={() => ask(null)} disabled={busy} title="Ask for the video without a cover frame">No cover</button>
      )}
      {error && <p className="pp-error" role="alert">{error}</p>}
    </div>
  );
}

function ElementCard({ projectPath, pkg, layout, el, env, template, asks, onApprove, onChanged }: {
  projectPath: string;
  pkg: PiecePackage;
  layout: PackageResponse["layout"];
  el: PackageElement;
  env: { coarse: boolean; canShareFiles: boolean };
  template: "v1" | "none";
  asks: Asks;
  onApprove: (file: string) => void;
  onChanged: () => void;
}) {
  const entry = asFileEntry(el);
  const download = el.file ? fileUrl(projectPath, el.file, { download: true }) : null;
  const media = el.file?.media;
  const toasts = useToasts();
  const [opening, setOpening] = useState(false);
  const open = async () => {
    setOpening(true);
    try {
      await openTarget(projectPath, pkg, el, layout);
    } finally {
      setOpening(false);
    }
  };
  const approvable = canApprove(el, template);
  const reopened = isReopened(el); // BL-127
  // BL-137: edit the text by hand, here too (its review is opened first when it has none)
  const [editing, setEditing] = useState<string | null>(null);
  const edit = usePostText(el.key === "post" ? el.review?.rid ?? null : null, `${editing}|${el.version}`);
  const startEditing = async () => {
    setOpening(true);
    try { setEditing(el.review!.rid ?? (await api.openReview({ path: projectPath, file: el.review!.file })).rid); } catch (e) { toasts.error(e); } finally { setOpening(false); }
  };
  return (
    <section className={`pp-card pp-card--${el.status} pp-card-${el.key}`} aria-label={ELEMENT_LABELS[el.key]}>
      <header className="pp-card-head">
        <h3>{ELEMENT_LABELS[el.key]}</h3>
        <span className={`pp-badge pp-badge--${reopened ? "reopened" : el.status}`}>
          <span aria-hidden>{statusGlyph(el.status, reopened)}</span> {reopened ? REOPENED : el.status === "final" ? "Final" : el.status === "chosen" ? CHOSEN_LABEL : el.status === "in-review" ? (el.key === "post" ? `In review, ${NOT_FINAL}` : "In review") : "Not produced"}
        </span>
        {reopened && <span className="pp-state muted">{stillFinal(el.finalState!.version)}</span>}
        {el.status !== "final" && el.status !== "missing" && <span className="pp-state muted">{statusText(el)}</span>}
      </header>
      {el.file ? (
        <div className="pp-file">
          {media === "image" && <img className="pp-thumb" src={fileUrl(projectPath, el.file)} alt="" loading="lazy" />}
          <div className="pp-file-meta">
            <span className="pp-file-name mono">{el.file.name}</span>
            <span className="muted small">{formatSize(el.file.size)}{el.status !== "final" && el.variants && el.variants.length > 1 ? ` · variants ${el.variants.join(", ")}` : ""}</span>
          </div>
        </div>
      ) : (
        <p className="muted pp-none">{el.key === "subtitles" ? "No .srt next to the video yet." : "The agent has not produced this yet."}</p>
      )}
      {el.chosenAfter && (
        <div className="pp-newer" role="status">
          <span><strong>{chosenAfterText(el.chosenAfter)} but {NOT_FINAL}.</strong> The one below is the final.</span>
          {template === "v1" && el.chosenAfter.file && <button type="button" className="btn" onClick={() => onApprove(el.chosenAfter!.file!)}>Approve {el.chosenAfter.variant.toUpperCase()} as final</button>}
        </div>
      )}
      {el.edited && !el.newer && <p className="small muted">{el.version != null ? versionLabel(el.version) : "The current version"} was edited by you.</p>}
      {el.newer && (
        <div className="pp-newer" role="status">
          <span><strong>{versionLabel(el.newer.version)}{el.edited ? ", edited by you," : ""} is {NOT_FINAL}.</strong> The text below is the final.</span>
          {template === "v1" && <button type="button" className="btn" onClick={() => onApprove(el.newer!.file)}>Approve {versionLabel(el.newer.version)} as final</button>}
        </div>
      )}
      {editing
        ? <PostEditor rid={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); onChanged(); }} />
        : el.key === "post" && <PostBlocks blocks={el.blocks} error={el.postError} />}
      <div className="pp-actions">
        {entry && download && (env.coarse ? (
          (media === "video" || media === "image") && <SaveToPhone projectPath={projectPath} entry={entry} env={env} downloadUrl={download} />
        ) : null)}
        {entry && download && (
          <a className="files-btn" href={download} download={entry.name}>Download</a>
        )}
        {approvable && (
          <button type="button" className="files-btn files-btn--final" onClick={() => onApprove(el.approve!)} title={el.status === "chosen" ? `Copy variant ${el.chosen} to final/${pkg.piece}/` : undefined}>
            Approve as final
          </button>
        )}
        {!approvable && el.approve && template !== "v1" && <p className="files-hint">{TEMPLATE_REQUIRED_HINT}</p>}
        {el.key === "post" && el.review && !editing && (
          <button type="button" className="btn pp-open-btn" onClick={startEditing} disabled={opening} data-edit-text>{edit?.hasDraft ? "Continue editing" : "Edit text"}</button>
        )}
        {(el.review || el.key === "subtitles" || !el.file) && (
          <button type="button" className="btn pp-open-btn" onClick={open} disabled={opening}>
            {el.review || (el.key === "subtitles" && pkg.elements[0]?.review) ? "Open review" : "Show in Files"}
          </button>
        )}
      </div>
      {el.key === "video" && el.cover && <VideoCover projectPath={projectPath} pkg={pkg} cover={el.cover} review={el.review ?? null} onChanged={onChanged} />}
      {isAskArtifact(el.key) && <AskAgent projectPath={projectPath} pkg={pkg} el={el} asks={asks} />}
    </section>
  );
}

function PostBlocks({ blocks, error }: { blocks?: PostBlock[]; error?: string }) {
  if (error) return <p className="pp-error">{error}</p>;
  if (!blocks?.length) return null;
  return (
    <ul className="pp-blocks">
      {blocks.map((b) => <PostBlockRow key={b.id} block={b} />)}
    </ul>
  );
}

function PostBlockRow({ block }: { block: PostBlock }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const count = blockCount(block);
  const copy = async () => {
    const ok = await copyText(block.text);
    setState(ok ? "copied" : "failed");
    setTimeout(() => setState("idle"), 2000);
  };
  return (
    <li className="pp-block">
      <div className="pp-block-head">
        <strong>{blockTitle(block)}</strong>
        <span className={`pp-counter pp-counter--${count.level}`}>
          {count.limit != null ? `${count.chars} / ${count.limit}` : `${count.chars}`}
          {count.level === "over" ? " · over the limit" : ""}
        </span>
        <button type="button" className={`btn small pp-copy${state === "copied" ? " done" : ""}`} onClick={copy} disabled={block.text === ""} aria-label={`Copy ${blockTitle(block)} text`}>
          {state === "copied" ? "Copied ✓" : state === "failed" ? "Copy failed" : "Copy"}
        </button>
      </div>
      <p className="pp-block-text">{block.text}</p>
    </li>
  );
}
