/**
 * `/p/<project>/publish/<piece>/covers` (EP-004, BL-059): the image-set reviews of one piece (cover 9:16, cover 4:5,
 * thumbnail 16:9; every version, newest first). A row opens its covers view in place
 * (`/publish/<piece>/covers?r=<rid>`, rendered by App.tsx). The package of the piece (BL-061) links its cover chips
 * here / to the review directly. Owner / local only: a reviewer never gets the frame, only the review they were given.
 */
import { useState } from "react";
import type { ProjectDetail } from "@core/api";
import { api } from "../api/client";
import { publishGroups, versionLabel, type PublishRow } from "../lib/coverReview";
import { formatRoute, navigate, onLinkClick } from "../lib/routes";

const STATE_TEXT: Record<string, string> = {
  reviewing: "In review",
  submitted: "Sent to the agent",
  processing: "Agent working",
  delivered: "New version delivered",
  closed: "Closed",
};

/** Where a covers review opens inside the frame. */
export const coversHref = (project: string, piece: string, rid?: string) =>
  `${formatRoute(project, "publish", [piece, "covers"])}${rid ? `?r=${encodeURIComponent(rid)}` : ""}`;

interface Props {
  project: string;
  piece: string;
  detail: ProjectDetail | null;
  loadError: string | null;
}

export function CoverList({ project, piece, detail, loadError }: Props) {
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const backHref = formatRoute(project, "publish", [piece]);
  const head = (
    <div className="pp-head">
      <a className="btn small" href={backHref} onClick={(e) => onLinkClick(e, backHref)}>‹ Package</a>
      <h2>Covers</h2>
      <span className="pp-piece-id mono">{piece}</span>
    </div>
  );
  if (loadError) return <div className="page">{head}<p className="muted">Cannot load this project: {loadError}</p></div>;
  if (!detail) return <div className="page">{head}<p className="muted">Loading…</p></div>;

  const rows = publishGroups(detail.reviewables ?? [], detail.pieces.map((p) => p.id))
    .filter((g) => g.piece === piece)
    .flatMap((g) => g.rows)
    .filter((r) => r.artifact !== "post");
  const open = async (r: PublishRow) => {
    setOpening(r.row.file);
    setError(null);
    try {
      const id = r.row.rid ?? (await api.openReview({ path: project, file: r.row.file })).rid;
      navigate(coversHref(project, piece, id));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setOpening(null);
    }
  };

  return (
    <div className="page review-list publish-list" data-publish-list>
      {head}
      {rows.length === 0 ? (
        <p className="muted">The agent has not produced covers for this piece yet. <a href={backHref} onClick={(e) => onLinkClick(e, backHref)}>Ask the agent for them from the package ›</a></p>
      ) : (
        <p className="muted review-list-hint">Pick one to compare its variants side by side, comment on a region and choose.</p>
      )}
      {error && <p className="banner warn" role="alert">{error}</p>}
      <ul className="project-list review-rows">
        {rows.map((r) => {
          const busy = opening === r.row.file;
          const meta = [r.version != null ? `v${String(r.version).padStart(2, "0")}` : versionLabel(r.row.name), r.row.name].join(" · ");
          return (
            <li key={r.row.file}>
              <button type="button" className="review-row" disabled={!r.row.openable || opening !== null} onClick={() => void open(r)} aria-busy={busy || undefined} title={r.row.file} data-publish-row={r.artifact}>
                <span className="review-row-main">
                  <strong className="review-row-name">{r.label}</strong>
                  <span className="muted review-row-meta">{meta}</span>
                </span>
                <span className="review-row-tags">
                  {r.row.missing ? (
                    <span className="review-chip review-chip--off">{r.row.freed ? "Removed to free space" : "File missing"}</span>
                  ) : r.row.review ? (
                    <>
                      <span className={`review-chip review-chip--${r.row.review.state}`}>{STATE_TEXT[r.row.review.state] ?? r.row.review.state}</span>
                      {r.row.review.counts.open > 0 ? <span className="review-chip review-chip--open">{r.row.review.counts.open} open</span> : <span className="muted review-row-count">{r.row.review.counts.total} comments</span>}
                    </>
                  ) : (
                    <span className="review-chip review-chip--new">Not reviewed yet</span>
                  )}
                  {busy && <span className="muted">Opening…</span>}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
