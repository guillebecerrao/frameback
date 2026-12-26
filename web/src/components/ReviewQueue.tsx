/**
 * BL-139: the Review list of a project, one row per piece: picture, number and short name, and what its video, cover and
 * text say, grouped by whose turn it is. Pressing a row opens what is next in that piece; pressing a cell, that element.
 * The arrow of a row unfolds the rest: every state in full, "Keep", who attends the piece and its earlier versions.
 * A slider sets the height of the rows, and of the picture with them. Rules: lib/reviewQueue.ts. Owner / local only.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import type { PieceSummary, ReviewableVideo } from "@core/api";
import { api } from "../api/client";
import { useMetrics } from "../hooks/useMetrics";
import { canKeep, isCover, thumbUrl } from "../lib/assetStatus";
import { readList, readRowSize, writeList, writeRowSize } from "../lib/listMemory";
import { openCell, openPublish, openVideo } from "../lib/openPiece";
import { FILTER_LABEL, LIST_FILTERS, STATUS_TEXT, formatAge, isUnseen, versionStatus, type ListFilter, type PieceView } from "../lib/reviewList";
import { CHIP_TONE, SIZE_STEPS, TURNS, around, assetCell, cellPhrase, cellTitle, cellTone, hiddenNote, onlySocial, passes, pictureHeight, queueItems, shortAge, visibleItems, type ListOrder, type QueueCell, type QueueItem, type Tone, type Turn } from "../lib/reviewQueue";
import { shortCount, viewsByPiece } from "../lib/metrics";
import { onLinkClick } from "../lib/routes";
import { usePublications } from "../hooks/usePublish";
import { useFrame } from "./AppShell";
import { PublishedLine } from "./PublishStatus";
import { ChevronIcon, FrameNextIcon, FramePrevIcon, SearchIcon } from "./icons";
import "./ReviewQueue.css";

const REFRESH_MS = 30_000;
const PHONE = "(max-width: 700px)";

function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const m = matchMedia(query);
    const update = () => setOn(m.matches);
    m.addEventListener("change", update);
    return () => m.removeEventListener("change", update);
  }, [query]);
  return on;
}

export function ReviewQueue({ project, rows, pieces }: { project: string; rows: ReviewableVideo[]; pieces: PieceSummary[] }) {
  const refresh = useFrame()?.refresh;
  const phone = useMedia(PHONE);
  const [now, setNow] = useState(() => Date.now());
  // the ages move on and the project is read again every 30 s while the list is on screen
  useEffect(() => {
    const id = window.setInterval(() => {
      setNow(Date.now());
      if (document.visibilityState === "visible") refresh?.();
    }, REFRESH_MS);
    return () => window.clearInterval(id);
  }, [refresh]);

  const [start] = useState(() => readList(project));
  const [filter, setFilter] = useState(start.filter);
  const [order, setOrder] = useState(start.order);
  const [q, setQ] = useState(start.q);
  const [folded, setFolded] = useState(start.folded);
  const [finding, setFinding] = useState(!!start.q);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [step, setStep] = useState(readRowSize);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const { publications, linked } = usePublications(project, now);
  const metrics = useMetrics(project, "list").data; // one question for the whole list, when it opens
  const views = useMemo(() => viewsByPiece(metrics?.posts ?? []), [metrics]);
  const items = useMemo(() => queueItems(rows, pieces, now, publications, linked), [rows, pieces, now, publications, linked]);
  const shown = useMemo(() => visibleItems(items, { filter, q, order }), [items, filter, q, order]);
  const keys = shown.map((x) => x.key).join("\n");
  useEffect(() => writeList(project, { filter, order, q, folded, keys: keys ? keys.split("\n") : [] }), [project, filter, order, q, folded, keys]);

  const list = useRef<HTMLDivElement>(null);
  const scroll = useRef(start.scroll);
  const rowsIn = () => [...(list.current?.querySelectorAll<HTMLElement>(".q-row") ?? [])];
  // coming back: same place, and the piece that was open in sight (previous / next may have gone further)
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    el.scrollTop = start.scroll;
    const row = rowsIn().find((r) => r.dataset.key === start.last);
    if (row) {
      const a = row.getBoundingClientRect(), b = el.getBoundingClientRect();
      if (a.top < b.top + 60 || a.bottom > b.bottom) row.scrollIntoView({ block: "center" });
      if (!phone) row.querySelector<HTMLElement>(".q-name")?.focus({ preventScroll: true });
    }
    return () => writeList(project, { scroll: scroll.current });
  }, []);
  // only while the list is as it was left: a filter chosen now hides nothing by surprise
  const asLeft = filter === start.filter && q === start.q && !!start.last && start.keys.includes(start.last);
  const hidden = hiddenNote(items, shown, { filter, q }, asLeft ? start.last : null);
  const [reveal, setReveal] = useState<string | null>(null);
  const showAll = () => {
    setReveal(hidden?.left ? start.last : null);
    setFilter(null);
    setQ("");
    setFolded({ you: false, agent: false, quiet: false }); // all of them, also the group that starts folded
  };
  useEffect(() => {
    if (reveal) rowsIn().find((r) => r.dataset.key === reveal)?.scrollIntoView({ block: "center" });
    setReveal(null);
  }, [reveal]);
  const toTop = () => { if (list.current) list.current.scrollTop = 0; };

  // ---- row size: the piece in the middle of the screen stays where it is while the rows grow or shrink
  const held = useRef<{ key: string; y: number; timer: number } | null>(null);
  const middle = (r: DOMRect) => r.top + r.height / 2;
  const resize = (next: number) => {
    if (held.current) window.clearTimeout(held.current.timer);
    else if (list.current) {
      const box = list.current.getBoundingClientRect();
      const near = rowsIn().map((r) => ({ key: r.dataset.key!, y: middle(r.getBoundingClientRect()) })).sort((a, b) => Math.abs(a.y - middle(box)) - Math.abs(b.y - middle(box)))[0];
      if (near) held.current = { ...near, timer: 0 };
    }
    if (held.current) held.current.timer = window.setTimeout(() => { held.current = null; }, 800); // one gesture, one piece
    setStep(next);
    writeRowSize(next);
  };
  useLayoutEffect(() => {
    const h = held.current;
    const row = h && rowsIn().find((r) => r.dataset.key === h.key);
    if (row && list.current) list.current.scrollTop += middle(row.getBoundingClientRect()) - h.y;
  }, [step]);

  const run = useCallback(async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }, []);
  const go = (item: QueueItem, cell: QueueCell | null) => { if (cell && !busy) void run(() => openCell(project, item, cell)); };

  const size = pictureHeight(step, phone);
  const wide = items.some((x) => x.view.assets[0]?.artifact === "thumb-16x9" || x.view.piece === null);
  const assets = items.some((x) => x.view.assets.length > 0);
  const style = { "--s": `${size}px`, "--pic": `${Math.round(wide ? size : Math.max(22, size * (items.some((x) => x.view.assets[0]?.artifact === "cover-4x5") ? 0.8 : 0.5625)))}px` } as CSSProperties;
  const row = (x: QueueItem) => (
    <Row key={x.key} project={project} x={x} views={x.view.piece === null ? undefined : views.get(x.view.piece)} now={now} size={size} last={start.last === x.key} open={open.has(x.key)} busy={busy}
      onToggle={() => setOpen((s) => { const n = new Set(s); if (!n.delete(x.key)) n.add(x.key); return n; })}
      onOpen={(c) => go(x, c)}
      onPublish={() => openPublish(project, x)}
      onVersion={(r) => { if (!busy) void run(() => openVideo(project, x, r)); }}
      onKeep={(a) => void run(async () => {
        await api.markProjectSeen({ path: project, keep: { piece: x.view.piece!, artifact: a.artifact, version: a.news!.version } });
        refresh?.();
      })} />
  );

  const onKey = (e: KeyboardEvent) => {
    const typing = (e.target as HTMLElement).matches("input, select");
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const all = rowsIn().map((r) => r.querySelector<HTMLElement>(".q-name")!);
      const at = rowsIn().findIndex((r) => r.contains(document.activeElement));
      e.preventDefault();
      all[Math.max(0, Math.min(all.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
    }
  };

  if (items.length === 0) {
    return (
      <div className="page">
        <h2>Review</h2>
        <p className="muted">There is no video to review in this project yet. Videos in the project folder, in <code>edit/</code> or in the deliveries show up here.</p>
      </div>
    );
  }
  const single = items.length === 1;
  const done = items.filter((x) => x.view.done).length;
  const filters = LIST_FILTERS.filter((f) => (f === "scheduled" ? filter === f || items.some((x) => x.social) : assets || f === "needs" || f === "new" || f === "agent"));
  const grouped = order === "turn" && !single;
  return (
    <div className={`queue${assets ? "" : " no-assets"}${single ? " is-single" : ""}`} style={style} data-tall={size >= 88 || undefined} onKeyDown={onKey}>
      <div className="q-tools">
        <h2>Review</h2>
        {!single && <span className="q-done">{done} of {items.length} videos final</span>}
        <label className="q-size" title="Row size">
          <span className="sr-only">Row size</span>
          <i aria-hidden className="q-size-mark" />
          <input type="range" min={0} max={SIZE_STEPS} step={1} value={step} aria-valuetext={`Picture ${size} pixels tall`} onChange={(e) => resize(Number(e.target.value))} />
          <i aria-hidden className="q-size-mark is-large" />
        </label>
        {!single && (
          <>
            <button type="button" className="q-find-btn" aria-label="Search" aria-expanded={finding} onClick={() => { setFinding(!finding); if (finding) setQ(""); }}><SearchIcon /></button>
            <label className={`q-find${finding ? " is-open" : ""}`}>
              <SearchIcon />
              <span className="sr-only">Find a piece by number or name</span>
              <input type="search" placeholder="Number or name" value={q} enterKeyHint="go" key={String(finding)} autoFocus={finding && !start.q}
                onChange={(e) => { setQ(e.target.value); toTop(); }}
                onKeyDown={(e) => {
                  if (e.key === "Escape" && q) { e.preventDefault(); setQ(""); }
                  if (e.key === "Enter" && q && shown[0]) go(shown[0], shown[0][shown[0].next]);
                }} />
            </label>
            <select className="q-order" aria-label="Order" value={order} onChange={(e) => { setOrder(e.target.value as ListOrder); toTop(); }}>
              <option value="turn">By turn</option>
              <option value="number">By number</option>
            </select>
            <div className="q-filters" role="group" aria-label="Show">
              {([null, ...filters] as (ListFilter | null)[]).map((f) => (
                <button key={f ?? "all"} type="button" className="q-filter" data-filter={f ?? "all"} aria-pressed={filter === f} title={f === "new" ? "Delivered by the agent and not opened yet" : undefined}
                  onClick={() => { setFilter(filter === f ? null : f); toTop(); }}>
                  {f ? FILTER_LABEL[f] : "All"} <b>{f ? items.filter((x) => passes(x, f)).length : items.length}</b>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
      {hidden && (
        <p className="q-hidden" role="status">
          <span>{hidden.left && <strong>{hidden.left} </strong>}{hidden.text}</span>
          <button type="button" className="btn small" onClick={showAll}>Show all</button>
        </p>
      )}
      {error && <p className="pp-error q-error" role="alert">{error}</p>}
      <div className="q-list" ref={list} onScroll={(e) => { scroll.current = e.currentTarget.scrollTop; }}>
        <div className="q-grid q-head" aria-hidden>
          <span /><span>Piece</span><span>Video</span>{assets && <><span>Cover</span><span>Text</span></>}<span className="q-r q-comments" title="Open comments">Comments</span><span className="q-r">Ver.</span><span className="q-r">Waiting</span><span />
        </div>
        {shown.length === 0 && (
          <p className="q-empty">
            {q ? `No piece matches “${q}”.` : filter === "needs" ? "Nothing waits on you." : "No piece here now."}
          </p>
        )}
        {!grouped && <ul className="q-rows">{shown.map(row)}</ul>}
        {grouped && TURNS.map((t) => {
          const mine = shown.filter((x) => x.turn === t.id);
          if (!mine.length) return null;
          // on the phone what is quiet starts folded, unless it is all there is
          const isFolded = !filter && !q && (folded[t.id] ?? (t.id === "quiet" && phone && mine.length < shown.length));
          return (
            <section key={t.id} aria-label={t.title} data-turn={t.id}>
              <button type="button" className="q-group" aria-expanded={!isFolded} onClick={() => setFolded({ ...folded, [t.id]: !isFolded } as Partial<Record<Turn, boolean>>)}>
                <ChevronIcon /> {t.title} <b className={`t-${t.id === "quiet" ? "none" : t.id}`}>{mine.length}</b> <span className="muted">{t.how}</span>
              </button>
              {!isFolded && <ul className="q-rows">{mine.map(row)}</ul>}
            </section>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------- row ----

interface RowProps {
  project: string;
  x: QueueItem;
  /** of what is published of the piece, on all its networks */
  views: number | undefined;
  now: number;
  size: number;
  last: boolean;
  open: boolean;
  busy: boolean;
  onToggle: () => void;
  onOpen: (c: QueueCell | null) => void;
  /** where a publication that failed or is in doubt is settled */
  onPublish: () => void;
  onVersion: (r: ReviewableVideo) => void;
  onKeep: (a: NonNullable<QueueCell["asset"]>) => void;
}

function Row({ project, x, views, now, size, last, open, busy, onToggle, onOpen, onPublish, onVersion, onKeep }: RowProps) {
  const next = x[x.next]!;
  const cells = [x.video, x.cover, x.text].filter((c): c is QueueCell => c !== null);
  const social = onlySocial(x) ? x.social!.needs : null;
  const more = cells.filter((c) => c.who === "you").length - 1;
  const allFinal = x.turn === "quiet" && cells.length > 1 && cells.every((c) => c.mainTone === "ok");
  return (
    <li className={`q-row${last ? " is-last" : ""}${x.social || views !== undefined ? " has-net" : ""}`} data-key={x.key} data-turn={x.turn}>
      <div className="q-grid">
        <Picture project={project} x={x} size={size} />
        <button type="button" className="q-name" title={x.full} onClick={() => (social ? onPublish() : onOpen(next))} aria-disabled={busy || undefined}>
          <span className="q-id">
            {x.num && <span className="q-num">{x.num}</span>}
            <span className="q-title">{x.name}</span>
            {x.fresh && <i className="q-new" title="New from the agent"><span className="sr-only">New from the agent</span></i>}
          </span>
          {(x.social || views !== undefined) && (
            <span className="q-social">
              {x.social && <span className={`q-net t-${x.social.tone}`} data-net={x.social.kind} title={x.social.needs?.why}><Mark tone={x.social.tone} /> <span>{x.social.text}</span></span>}
              {views !== undefined && <span className="q-views" title={`${views.toLocaleString("en-US")} views, adding up the networks where it is published`}>{shortCount(views)} views</span>}
            </span>
          )}
        </button>
        {cells.map((c) => <Cell key={c.key} c={c} name={x.name} onOpen={() => onOpen(c)} />)}
        {cells.length === 1 && <><span className="q-blank" /><span className="q-blank" /></>}
        {cells.length === 2 && <span className="q-blank" />}
        <span className="q-meta q-r">{x.comments || ""}</span>
        <span className="q-meta q-r">{x.version !== null ? `v${x.version}` : ""}</span>
        <span className="q-meta q-wait q-r" title={x.since ? `Since ${when(x.since)}` : undefined}>{x.since ? shortAge(x.since, now) : ""}</span>
        <span className="q-line2">
          {social ? <><Mark tone={x.social!.tone} /><span className={`q-words t-${x.social!.tone}`}>{social.why}</span></> : allFinal ? <><Mark tone="ok" /><span className="q-words t-ok">Everything final</span></> : <><Mark tone={cellTone(next)} /><span className={`q-words t-${cellTone(next)}`}>{cellPhrase(next)}</span></>}
          {more > 0 && <span className="q-more">+{more} more</span>}
        </span>
        <button type="button" className="q-toggle" aria-expanded={open} aria-label={`Details of ${x.name}`} onClick={onToggle}><ChevronIcon /></button>
      </div>
      {open && <Detail project={project} x={x} now={now} busy={busy} onOpen={onOpen} onPublish={onPublish} onVersion={onVersion} onKeep={onKeep} />}
    </li>
  );
}

function Cell({ c, name, onOpen }: { c: QueueCell; name: string; onOpen: () => void }) {
  const work = c.chips[0];
  return (
    <button type="button" className="q-cell" data-cell={c.key} onClick={onOpen} title={cellTitle(c)} aria-label={`${c.label} of ${name}: ${cellTitle(c)}`} disabled={c.key === "video" && c.mainTone === "none"}>
      <Mark tone={cellTone(c)} />
      <span className="q-state">
        <span className={`q-main t-${c.mainTone}`}>{c.main}</span>
        {work && <span className={`q-work t-${CHIP_TONE[work.tone]}`}>{work.text}</span>}
      </span>
    </button>
  );
}

/** The piece's cover, or one option (dashed); without any, a frame of its video, greyed and with a play mark so it is not taken for a cover. */
function Picture({ project, x, size }: { project: string; x: QueueItem; size: number }) {
  const cover = x.view.assets.filter(isCover).find((a) => a.thumb)?.thumb ?? null;
  const video = x.view.current && !x.view.current.missing ? x.view.current : null;
  const src = cover ? { file: cover.file, at: Math.floor(cover.mtimeMs) } : video ? { file: video.file, at: video.mtime ?? "" } : null;
  const [failed, setFailed] = useState<string | null>(null);
  const id = src ? `${src.file} ${src.at}` : null;
  const wide = x.view.assets[0]?.artifact === "thumb-16x9";
  if (!src || failed === id) return <span className="q-pic"><span className={`q-none${wide ? " is-wide" : ""}`} title="No picture" /></span>;
  const kind = cover ? (cover.option ? "is-option" : "") : "is-frame";
  const title = cover ? (cover.option ? "One of the options, not chosen" : undefined) : "A frame of the video. This piece has no cover yet";
  return (
    <span className="q-pic">
      <span className={`q-img ${kind}`} title={title}>
        <img src={thumbUrl(project, src, size * window.devicePixelRatio > 240 ? 480 : 240)} alt={title ?? ""} loading="lazy" decoding="async" onError={() => setFailed(id)} />
      </span>
    </span>
  );
}

const MARKS: Record<Tone, ReactNode> = { // a shape as well as a colour
  you: <circle cx="6" cy="6" r="4.5" fill="currentColor" />,
  agent: <circle cx="6" cy="6" r="4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeDasharray="4 2.3" />,
  late: <path d="M6 1 11.3 10.5H.7Z" fill="currentColor" />,
  ok: <path d="m2 6.4 2.7 2.7L10 3.4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />,
  none: <path d="M3 6h6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />,
  idle: <circle cx="6" cy="6" r="3.7" fill="none" stroke="currentColor" strokeWidth="1.4" />,
};
const Mark = ({ tone }: { tone: Tone }) => <svg className={`q-mark t-${tone}`} viewBox="0 0 12 12" aria-hidden>{MARKS[tone]}</svg>;

// ------------------------------------------------------------------- detail ----

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "");

function Detail({ project, x, now, busy, onOpen, onPublish, onVersion, onKeep }: Pick<RowProps, "project" | "x" | "now" | "busy" | "onOpen" | "onPublish" | "onVersion" | "onKeep">) {
  const { view } = x;
  const covers = view.assets.filter(isCover);
  const cells = [x.video, ...view.assets.map((a) => assetCell(a, now, covers.length > 1))];
  return (
    <div className="q-detail">
      <p className="q-facts">
        <span className="mono">{view.current?.name ?? x.full}</span>
        {view.current?.activityAt && <span>{when(view.current.activityAt)}</span>}
        <Attends view={view} now={now} />
      </p>
      {x.social?.needs && (
        <p className="q-facts q-why">
          <span><strong className={`t-${x.social.tone}`}>{x.social.kind === "failed" ? "Failed" : "Not sure"}.</strong> {x.social.needs.why}</span>
          <button type="button" className="btn small" onClick={onPublish}>Open in Publish</button>
        </p>
      )}
      {view.piece && <PublishedLine project={project} piece={view.piece} />}
      <ul className="q-parts">
        {cells.map((c) => (
          <li key={c.asset?.artifact ?? "video"}>
            <button type="button" className="q-part" data-part={c.asset?.artifact ?? "video"} onClick={() => onOpen(c)} disabled={busy || (c.key === "video" && !view.current?.openable)}>
              <Mark tone={cellTone(c)} />
              <span className="q-part-label">{c.label}</span>
              <span className="q-part-state">
                <span className={`t-${c.mainTone}`}>{c.main}</span>
                {c.chips.map((w) => <span key={w.key} className={`q-work t-${CHIP_TONE[w.tone]}`} title={w.title}>{w.text}</span>)}
              </span>
            </button>
            {c.asset && canKeep(c.asset) && (
              <button type="button" className="btn small q-keep" disabled={busy} onClick={() => onKeep(c.asset!)} title="Stop asking about the new round and keep what you had">
                Keep {c.asset.version !== null ? `v${String(c.asset.version).padStart(2, "0")}` : "final"}
              </button>
            )}
          </li>
        ))}
      </ul>
      {view.earlier.length > 0 && (
        <div className="q-earlier">
          <h3>Earlier versions</h3>
          <ul>
            {view.earlier.map((r) => (
              <li key={r.file}>
                <button type="button" className="q-version" disabled={busy || !r.openable} onClick={() => onVersion(r)} title={r.file}>
                  <b>{r.version !== null ? `v${r.version}` : r.name}</b>
                  <span>{isUnseen(r) && versionStatus(r) !== "final" ? "Not opened" : STATUS_TEXT[versionStatus(r)]}</span>
                  <span className="muted">{when(r.activityAt)}{r.review?.counts.total ? ` · ${r.review.counts.total} comment${r.review.counts.total === 1 ? "" : "s"}` : ""}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function Attends({ view, now }: { view: PieceView; now: number }) {
  if (view.done || !view.agent) return null;
  const names = view.agent.listeners.join(", ");
  return (
    <span className={`q-agent q-agent--${view.agent.presence}`}>
      <i aria-hidden /> {view.agent.presence === "none" ? "No agent session listens to this video" : view.agent.presence === "listening" ? `Listening now: ${names}` : `Maybe listening: ${names}`}
      {view.notTaken && ` · Process review sent ${formatAge(Math.max(0, now - Date.parse(view.notTaken.since)))} ago, not taken`}
    </span>
  );
}

// ---------------------------------------------------------- the open piece ----

/**
 * Above an open piece: the previous and the next one, in the filter, the search and the order the list was left with, and
 * its video, cover and text one press away. Not shown with a single piece, nor with the phone sideways.
 */
export function PieceBar({ project, rows, pieces, current, part, backHref }: {
  project: string;
  rows: ReviewableVideo[];
  pieces: PieceSummary[];
  /** the piece, or the file of a video without one */
  current: string;
  /** the part on screen; null = the whole package */
  part: QueueCell["key"] | null;
  /** the way back to the list, where the screen below has none of its own */
  backHref: string | null;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = Date.now();
  const items = useMemo(() => queueItems(rows, pieces, now), [rows, pieces, Math.floor(now / 60_000)]);
  const item = items.find((x) => x.key === current);
  const [left] = useState(() => readList(project));
  const at = around(items, current, left.keys);
  if (!item || !at || items.length < 2) return null;
  const go = async (x: QueueItem, c: QueueCell) => {
    setBusy(true);
    setError(null);
    try { await openCell(project, x, c); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const step = (x: QueueItem | null, word: "Previous" | "Next") => {
    const name = x ? [x.num, x.name].filter(Boolean).join(" ") : "none";
    return (
      <button type="button" className="btn small pb-step" data-step={word.toLowerCase()} disabled={!x || busy} onClick={() => x && void go(x, x[x.next]!)} title={`${word}: ${name}`} aria-label={`${word} piece: ${name}`}>
        {word === "Previous" && <FramePrevIcon />}<span className="pb-long">{word === "Next" && x ? `Next: ${name}` : word}</span>{word === "Next" && <FrameNextIcon />}
      </button>
    );
  };
  const cells = [item.video, item.cover, item.text].filter((c): c is QueueCell => c !== null);
  return (
    <nav className="piece-bar" aria-label="Pieces">
      {backHref && <a className="back-to-list" href={backHref} onClick={(e) => onLinkClick(e, backHref)}><span aria-hidden>←</span> <span className="pb-long">Reviews</span><span className="sr-only">Back to Reviews</span></a>}
      {step(at.prev, "Previous")}
      <span className="pb-who"><b>{[item.num, item.name].filter(Boolean).join(" · ")}</b> <span className="muted">{at.index + 1} of {at.total}</span></span>
      <span className="pb-parts" role="group" aria-label="Parts of the piece">
        {cells.map((c) => (
          <button key={c.key} type="button" className="pb-part" data-part={c.key} aria-current={c.key === part || undefined} disabled={busy || (c.key === "video" && !item.view.current?.openable)} onClick={() => { if (c.key !== part) void go(item, c); }} title={cellTitle(c)} aria-label={`${c.label}: ${cellTitle(c)}`}>
            <Mark tone={cellTone(c)} /> {c.key === "video" ? "Video" : c.key === "text" ? "Text" : "Cover"} <span className={`pb-state t-${cellTone(c)}`}>{c.chips[0]?.text ?? c.main}</span>
          </button>
        ))}
      </span>
      {step(at.next, "Next")}
      {error && <span className="pp-error" role="alert">{error}</span>}
    </nav>
  );
}
