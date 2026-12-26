/**
 * Pieces of the covers view (EP-004 P3, BL-059): the region layer on one variant (drag = region, tap = point; reuses
 * the BL-029 geometry and handles), a variant card of the compare row / phone grid, the same-height row itself, the
 * phone region bar and the full-screen stage. Names and files are rendered as text; images come from
 * `/media/<rid>/asset/<variant>` (extension + magic bytes checked by the server).
 */
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { AssetVariantView } from "@core/api";
import type { Comment, Region } from "@core/schema";
import { containedRect, isClick, rectFromPoints, regionStyle, toNormalized, type RectRegion } from "../lib/region";
import { commentsOn, rowHeight, variantRatio } from "../lib/coverReview";
import { isResolved } from "../lib/comments";
import type { ImageArtifactId } from "../lib/feedPreview";
import { EditableRegion } from "./Player";

/** Size of an element, live. */
export function useBoxSize<T extends HTMLElement>(): [React.RefObject<T>, { w: number; h: number }] {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize((s) => (Math.abs(s.w - e.contentRect.width) < 0.5 && Math.abs(s.h - e.contentRect.height) < 0.5 ? s : { w: e.contentRect.width, h: e.contentRect.height })));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size];
}

// ------------------------------------------------------------------ region layer ----

interface LayerProps {
  /** comments of this variant (their regions are drawn as ghosts) */
  comments: Comment[];
  focusId: string | null;
  hideResolved: boolean;
  /** the region of the draft on this variant, editable with handles */
  draftRegion: Region | null;
  /** drag = region, tap = point */
  canDraw: boolean;
  onRegion: (r: Region) => void;
}

/** The overlay of one variant: other comments' regions, the region being drawn, and the draft's editable region. */
export function RegionLayer({ comments, focusId, hideResolved, draftRegion, canDraw, onRegion }: LayerProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [drawing, setDrawing] = useState<RectRegion | null>(null);
  const gesture = useRef<{ x: number; y: number } | null>(null);
  const frame = () => {
    const r = ref.current!.getBoundingClientRect();
    return { r, box: { x: 0, y: 0, w: r.width, h: r.height } };
  };
  const norm = (e: { clientX: number; clientY: number }) => {
    const { r, box } = frame();
    return toNormalized(e.clientX - r.left, e.clientY - r.top, box);
  };
  const onDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!canDraw || e.button !== 0) return;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* a pointer the browser no longer tracks: draw without capture */ }
    gesture.current = norm(e);
  };
  const onMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const o = gesture.current;
    if (!o) return;
    const now = norm(e);
    setDrawing(isClick(o, now, frame().box) ? null : rectFromPoints(o, now));
  };
  const onUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const o = gesture.current;
    if (!o) return;
    gesture.current = null;
    setDrawing(null);
    const now = norm(e);
    onRegion(isClick(o, now, frame().box) ? { shape: "point", x: now.x, y: now.y } : rectFromPoints(o, now));
  };
  const shown = comments.filter((c) => c.anchor.region && (!hideResolved || !isResolved(c) || c.id === focusId));
  return (
    <div
      ref={ref}
      className={`cr-layer${canDraw ? " drawing" : ""}`}
      onPointerDown={onDown}
      onPointerMove={onMove}
      onPointerUp={onUp}
      onPointerCancel={() => { gesture.current = null; setDrawing(null); }}
      data-region-layer
    >
      {shown.map((c) => {
        const r = c.anchor.region!;
        const cls = `ghost${c.id === focusId ? " focus" : ""}`;
        const tag = <span className="ghost-tag">{c.id.replace(/^c-0*/, "")}</span>;
        return r.shape === "rect"
          ? <div key={c.id} className={`region-rect ${cls}`} style={regionStyle(r)} data-ghost={c.id}>{tag}</div>
          : <div key={c.id} className={`region-point ${cls}`} style={{ left: `${r.x * 100}%`, top: `${r.y * 100}%` }} data-ghost={c.id}>{tag}</div>;
      })}
      {drawing && <div className="region-rect live" style={regionStyle(drawing)} />}
      {draftRegion && !drawing && <EditableRegion region={draftRegion} layerRef={ref} onChange={onRegion} locked={!canDraw} />}
    </div>
  );
}

// ------------------------------------------------------------------ variant card ----

export interface CardActions {
  canChoose: boolean;
  editable: boolean;
  onChoose: (variant: string) => void;
  onComment: (variant: string) => void;
  onAsk: (variant: string) => void;
  /** phone grid: a tap opens the variant full screen */
  onOpen: (variant: string) => void;
  onRegion: (variant: string, r: Region) => void;
}

interface CardProps extends CardActions {
  v: AssetVariantView;
  artifact: ImageArtifactId;
  comments: Comment[];
  focusId: string | null;
  hideResolved: boolean;
  chosen: boolean;
  /** the variant of the draft (highlighted) and its region */
  draftVariant: string | null;
  draftRegion: Region | null;
  /** fixed height of the compare row; null = the phone grid (fills the column at its ratio) */
  height: number | null;
  /** phone (portrait grid or landscape row): a tap opens the variant full screen; no drawing on the small card */
  tapOpen: boolean;
}

export function VariantCard(p: CardProps) {
  const { v, artifact, height } = p;
  const L = v.id.toUpperCase();
  const ratio = variantRatio(v, artifact);
  const mine = commentsOn(p.comments, v.id);
  const open = mine.filter((c) => !isResolved(c)).length;
  const grid = height == null;
  const tap = p.tapOpen;
  const drafting = p.draftVariant === v.id;
  const style = grid ? { aspectRatio: String(ratio) } : { height, width: Math.round(height * ratio) };
  return (
    <figure
      className={`cr-card${p.chosen ? " chosen" : ""}${drafting ? " drafting" : ""}${v.missing ? " missing" : ""}`} data-variant={v.id} aria-label={`Variant ${L}${p.chosen ? ", chosen" : ""}`}
      style={grid ? undefined : { width: Math.round(height * ratio) }}
    >
      <div className="cr-media" style={style}>
        {v.missing ? (
          <div className="cr-missing" role="img" aria-label={`Variant ${L}: ${v.freed ? "removed to free up space" : "missing file"}`}>
            <span className="cr-missing-letter">{L}</span>
            <span>{v.freed ? "removed to free up space" : "missing file"}</span>
            <span className="cr-missing-name mono">{v.name}</span>
          </div>
        ) : (
          <>
            <img src={v.url} alt={`Variant ${L}`} draggable={false} />
            <RegionLayer
              comments={mine} focusId={p.focusId} hideResolved={p.hideResolved}
              draftRegion={drafting ? p.draftRegion : null}
              canDraw={!tap && p.editable}
              onRegion={(r) => p.onRegion(v.id, r)}
            />
            {tap && <button type="button" className="cr-open" onClick={() => p.onOpen(v.id)} aria-label={`Open variant ${L} full screen`} />}
          </>
        )}
        <span className="cr-letter" aria-hidden>{L}</span>
        {p.chosen && <span className="cr-chosen-badge" aria-hidden>★ Chosen</span>}
      </div>
      <figcaption className="cr-cap">
        <button
          type="button" className={`cr-star${p.chosen ? " on" : ""}`} aria-pressed={p.chosen} disabled={!p.canChoose || v.missing}
          onClick={() => p.onChoose(v.id)} title={p.chosen ? "Chosen. Click again to clear the choice." : `Choose ${L} for this piece`} data-choose={v.id}
        >
          <span aria-hidden>{p.chosen ? "★" : "☆"}</span> {p.chosen ? "Chosen" : "Choose"}
        </button>
        {mine.length > 0 && <span className="cr-count" title={`${mine.length} comment(s), ${open} open`}>{mine.length} <span className="sr-only">comments</span><span aria-hidden>💬</span></span>}
        <span className="spacer" />
        {!tap && (
          <>
            <button type="button" className="btn small" onClick={() => p.onComment(v.id)} disabled={!p.editable || v.missing} data-comment-variant={v.id}>Comment</button>
            <button type="button" className="btn small" onClick={() => p.onAsk(v.id)} disabled={!p.editable || v.missing} title={`Ask the agent for more variants based on ${L}`} data-ask-variant={v.id}>More like {L}</button>
          </>
        )}
      </figcaption>
    </figure>
  );
}

// ------------------------------------------------------------------ compare row ----

interface RowProps extends CardActions {
  variants: AssetVariantView[];
  artifact: ImageArtifactId;
  comments: Comment[];
  focusId: string | null;
  hideResolved: boolean;
  chosen: string | null;
  draftVariant: string | null;
  draftRegion: Region | null;
  /** phone portrait: a 2-column grid instead of one row */
  grid: boolean;
  /** phone: tap a card to open it full screen */
  tapOpen: boolean;
}

/** Every variant of the version side by side at the same height (desktop, landscape) or a 2-column grid (phone). */
export function CompareRow(p: RowProps) {
  const [ref, size] = useBoxSize<HTMLDivElement>();
  const ratios = p.variants.map((v) => variantRatio(v, p.artifact));
  // caption (≈ 44 px) and padding (2 × 16 px) out of the height
  const h = rowHeight(ratios, size.w - 32, size.h - (p.tapOpen ? 40 : 76) - (p.tapOpen ? 24 : 40), p.tapOpen ? 10 : 16, p.tapOpen ? 120 : 180, 1100);
  return (
    <div ref={ref} className={`cr-compare${p.grid ? " grid" : ""}`} data-compare-row>
      <div className="cr-row">
        {p.variants.map((v) => (
          <VariantCard
            key={v.id} {...p} v={v} chosen={p.chosen === v.id}
            height={p.grid ? null : size.w > 0 ? h : p.tapOpen ? 120 : 180}
          />
        ))}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ phone pieces ----

/** Comment / Redraw / Cancel while a region is being placed on the phone (BL-029 r2 pattern). */
export function RegionBar({ region, onComment, onRedraw, onCancel }: { region: Region | null; onComment: () => void; onRedraw: () => void; onCancel: () => void }) {
  const above = region ? region.y : 1;
  const below = region ? 1 - (region.shape === "rect" ? region.y + region.h : region.y) : 1;
  return (
    <div className={`region-bar ${above > below ? "top" : "bottom"}`} role="toolbar" aria-label="Region">
      <button className="btn primary" onClick={onComment}>Comment</button>
      <button className="btn" onClick={onRedraw}>Redraw</button>
      <button className="btn" onClick={onCancel}>Cancel</button>
    </div>
  );
}

/** One variant as large as the screen allows (contain), with its region layer; drawing always on while editable. */
export function FullStage({ v, artifact, comments, focusId, hideResolved, draftRegion, editable, onRegion, bar }: {
  v: AssetVariantView;
  artifact: ImageArtifactId;
  comments: Comment[];
  focusId: string | null;
  hideResolved: boolean;
  draftRegion: Region | null;
  editable: boolean;
  onRegion: (r: Region) => void;
  bar: React.ReactNode;
}) {
  const [ref, size] = useBoxSize<HTMLDivElement>();
  const ratio = variantRatio(v, artifact);
  const f = containedRect(size.w, size.h, ratio * 1000, 1000);
  return (
    <div className="cr-stage" ref={ref}>
      {v.missing ? (
        <div className="cr-missing big" role="img" aria-label={`Variant ${v.id.toUpperCase()}: ${v.freed ? "removed to free up space" : "missing file"}`}>
          <span className="cr-missing-letter">{v.id.toUpperCase()}</span><span>{v.freed ? "removed to free up space" : "missing file"}</span><span className="cr-missing-name mono">{v.name}</span>
        </div>
      ) : size.w > 0 && (
        <div className="cr-stage-frame" style={{ left: f.x, top: f.y, width: f.w, height: f.h }} data-variant={v.id}>
          <img src={v.url} alt={`Variant ${v.id.toUpperCase()}`} draggable={false} />
          <RegionLayer comments={commentsOn(comments, v.id)} focusId={focusId} hideResolved={hideResolved} draftRegion={draftRegion} canDraw={editable} onRegion={onRegion} />
        </div>
      )}
      {bar}
      {editable && !v.missing && !bar && !draftRegion && <div className="cr-hint">Drag to outline a region · tap for a point</div>}
    </div>
  );
}
