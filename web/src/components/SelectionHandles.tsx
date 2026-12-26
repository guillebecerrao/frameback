import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import { resolveTargetTime } from "@core/script";
import { textOffsetIn, textSelection, transcriptSelection, type Highlight, type SelectionTarget } from "../lib/anchor";
import { extremes, type Box } from "../lib/anchorCard";
import { getHighlightState, getTouchOrigin, retargetHighlight, setTouchHighlight, subscribeHighlight } from "../lib/script-highlight";
import { moveTextEdge, moveTranscriptEdge, snapWordEnd, snapWordStart, stepTextEdge, type Edge } from "../lib/script-handles";
import type { ScriptView } from "../lib/script-view";
import { useScriptComments } from "./ScriptComments";

/**
 * Selection handles (BL-082): once script text is selected, two bars ("llavecitas", like iOS) at its ends move the start
 * and the end. Finger (>= 44px hit area, the finger's touch point is offset so the text stays visible) or mouse; the
 * edge snaps to words, never crosses the other one (at least one word) and never leaves its section/field. Moving an
 * edge updates Frameback's highlight, the time range on the timeline and, while the composer is open, the draft's
 * target (quote / offsets / time) without touching what was typed. Keyboard: Tab to a handle, Arrow keys move it by a word.
 *
 * Shown for the touch selection, the composer's locked fragment, and (fine pointers only; touch screens have their own
 * native handles on a native selection) the settled mouse selection: dragging a handle then makes the selection
 * Frameback's own, like the touch one.
 */
const EDGE = 56;
/** the finger must travel this far before the pane auto-scrolls under it (a still finger on the handle never scrolls) */
const SLOP = 8;
const HIT = 44;
const KNOB = 7;
const INSET = 3;

interface Geo { first: Box; last: Box; vis: { start: boolean; end: boolean } }
const same = (a: Geo | null, b: Geo | null) => a === b || (!!a && !!b && JSON.stringify(a) === JSON.stringify(b));

function selectionRects(sc: HTMLElement, live: boolean): Box[] {
  const out: Box[] = [];
  sc.querySelectorAll<HTMLElement>(".fb-sel").forEach((m) => { for (const r of Array.from(m.getClientRects())) if (r.width > 0 || r.height > 0) out.push(r); });
  if (!out.length && live) {
    const s = window.getSelection();
    if (s && s.rangeCount && !s.isCollapsed) for (const r of Array.from(s.getRangeAt(0).getClientRects())) if (r.width > 0 && r.height > 0) out.push(r);
  }
  return out;
}

function caretAt(x: number, y: number): { node: Node; offset: number } | null {
  const d = document as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null; caretRangeFromPoint?: (x: number, y: number) => Range | null };
  if (d.caretPositionFromPoint) { const p = d.caretPositionFromPoint(x, y); return p ? { node: p.offsetNode, offset: p.offset } : null; }
  if (d.caretRangeFromPoint) { const r = d.caretRangeFromPoint(x, y); return r ? { node: r.startContainer, offset: r.startOffset } : null; }
  return null;
}

export function SelectionHandles({ scroller, view }: { scroller: RefObject<HTMLDivElement | null>; view: ScriptView }) {
  const ctx = useScriptComments();
  const hl = useSyncExternalStore(subscribeHighlight, getHighlightState, getHighlightState);
  const [geo, setGeo] = useState<Geo | null>(null);
  const [settled, setSettled] = useState(false);
  const [dragging, setDragging] = useState<Edge | null>(null);
  const geoRef = useRef<Geo | null>(null);
  geoRef.current = geo;
  const viewRef = useRef(view);
  viewRef.current = view;
  const drag = useRef<{ edge: Edge; id: number; dx: number; dy: number; x: number; y: number; x0: number; y0: number; moved: boolean; raf: number } | null>(null);
  const fine = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(hover: hover) and (pointer: fine)").matches;

  const h = hl.highlight;
  const active = !!ctx && !ctx.readOnly && !!h && (hl.phase === "touch" || hl.phase === "locked" || (hl.phase === "live" && fine && settled));

  // the mouse selection is "settled" once the button is up and it stopped changing
  useEffect(() => {
    setSettled(false);
    if (hl.phase !== "live") return;
    let down = false, t = 0;
    const arm = () => { window.clearTimeout(t); t = window.setTimeout(() => { if (!down) setSettled(true); }, 220); };
    const onDown = () => { down = true; window.clearTimeout(t); };
    const onUp = () => { down = false; arm(); };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("pointerup", onUp, true);
    arm();
    return () => { window.clearTimeout(t); document.removeEventListener("pointerdown", onDown, true); document.removeEventListener("pointerup", onUp, true); };
  }, [h, hl.phase]);

  const measure = useCallback(() => {
    const sc = scroller.current;
    const st = getHighlightState();
    if (!sc || !st.highlight || sc.clientHeight === 0) { setGeo((g) => (g ? null : g)); return; }
    const ex = extremes(selectionRects(sc, st.phase === "live"));
    if (!ex) { setGeo((g) => (g ? null : g)); return; }
    const box = sc.getBoundingClientRect();
    const inside = (b: Box) => b.bottom > box.top + 4 && b.top < box.bottom - 4 && b.left >= box.left - 2 && b.left <= box.right + 2;
    const plain = (r: Box): Box => ({ top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) });
    const first = plain(ex.first), last = plain(ex.last);
    const next: Geo = { first, last, vis: { start: inside(first), end: inside({ ...last, left: last.right }) } };
    setGeo((g) => (same(g, next) ? g : next));
  }, [scroller]);

  useLayoutEffect(() => { if (active) measure(); else setGeo(null); }, [active, hl, measure]);
  useEffect(() => {
    if (!active) return;
    const sc = scroller.current;
    sc?.addEventListener("scroll", measure, { passive: true });
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    const poll = window.setInterval(measure, 250);
    const raf = requestAnimationFrame(measure);
    return () => { sc?.removeEventListener("scroll", measure); window.removeEventListener("resize", measure); window.removeEventListener("scroll", measure, true); window.clearInterval(poll); cancelAnimationFrame(raf); };
  }, [active, scroller, measure]);

  // a mouse selection taken over by the handles drops like a native one when the pointer goes down elsewhere
  useEffect(() => {
    if (!active || hl.phase !== "touch") return;
    const onDown = (e: PointerEvent) => {
      if (e.pointerType !== "mouse" || getHighlightState().phase !== "touch") return;
      const t = e.target as Element | null;
      if (t?.closest(".sp-handle, .sp-selbar")) return;
      if (getTouchOrigin() === "handles") setTouchHighlight(null, null);
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => document.removeEventListener("pointerdown", onDown, true);
  }, [active, hl.phase]);

  /** Move one edge to a new range of the same field/section; false when it is not a valid selection (or moved the other edge). */
  const commit = useCallback((edge: Edge, to: { g0: number; g1: number } | { start: number; end: number }, full?: string): boolean => {
    const cur = getHighlightState().highlight;
    const v = viewRef.current;
    if (!cur) return false;
    let res: SelectionTarget | null = null;
    if (cur.kind === "transcript" && "g0" in to) {
      if (to.g0 === cur.g0 && to.g1 === cur.g1) return false;
      res = transcriptSelection(v.words, v.script, v.auto, cur.id, to.g0, to.g1);
    } else if (cur.kind === "text" && "start" in to && full != null) {
      if (to.start === cur.start && to.end === cur.end) return false;
      res = textSelection(v.script, v.auto, cur.id, cur.field, full, to.start, to.end);
    }
    const nh: Highlight | undefined = res?.highlight;
    if (!res || !nh || nh.kind !== cur.kind) return false;
    // the quote cap must not move the edge that is not being dragged
    if (nh.kind === "transcript" && "g0" in to && (edge === "start" ? nh.g1 !== to.g1 : nh.g0 !== to.g0)) return false;
    if (nh.kind === "text" && "start" in to && (edge === "start" ? nh.end !== to.end : nh.start !== to.start)) return false;
    const span = resolveTargetTime(v.script, res.target, { selection: res.selection ?? null });
    const wasLive = getHighlightState().phase === "live";
    retargetHighlight(nh, span, res);
    if (wasLive) window.getSelection()?.removeAllRanges();
    if (getHighlightState().phase === "locked") ctx?.onRetarget?.(res.target, res.selection ?? null);
    return true;
  }, [ctx]);

  const fieldEl = (sc: HTMLElement, cur: Extract<Highlight, { kind: "text" }>) =>
    sc.querySelector<HTMLElement>(`[data-target-kind="text"][data-target-id="${CSS.escape(cur.id)}"][data-target-field="${cur.field}"]`);

  /** drag: the probe point (finger or mouse minus the grab offset) -> the word / caret under it */
  const probe = useCallback(() => {
    const d = drag.current, sc = scroller.current, cur = getHighlightState().highlight;
    if (!d || !sc || !cur) return;
    const box = sc.getBoundingClientRect();
    const px = Math.min(box.right - 2, Math.max(box.left + 2, d.x - d.dx + (d.edge === "start" ? INSET : -INSET)));
    const py = Math.min(box.bottom - 2, Math.max(box.top + 2, d.y - d.dy));
    if (cur.kind === "transcript") {
      const els = document.elementsFromPoint(px, py);
      let gi: number | null = null;
      for (const el of els) {
        const w = el.closest<HTMLElement>("[data-w]");
        if (!w) continue;
        gi = w.closest<HTMLElement>('[data-target-kind="transcript"]')?.dataset.targetId === cur.id ? Number(w.dataset.w) : null;
        break;
      }
      if (gi == null) { // between words or lines: the nearest word of the same section's paragraph
        const para = els.map((e) => e.closest<HTMLElement>('[data-target-kind="transcript"]')).find((p) => p && p.dataset.targetId === cur.id);
        if (para) {
          let bestD = Infinity;
          para.querySelectorAll<HTMLElement>("[data-w]").forEach((c) => {
            const r = c.getBoundingClientRect();
            const dx = px < r.left ? r.left - px : px > r.right ? px - r.right : 0;
            const dy = py < r.top ? r.top - py : py > r.bottom ? py - r.bottom : 0;
            if (dy * 4 + dx < bestD) { bestD = dy * 4 + dx; gi = Number(c.dataset.w); }
          });
        }
      }
      if (gi == null) return;
      const [g0, g1] = moveTranscriptEdge(cur.g0, cur.g1, d.edge, gi, viewRef.current.words.text.length);
      commit(d.edge, { g0, g1 });
    } else {
      const el = fieldEl(sc, cur);
      const c = caretAt(px, py);
      if (!el || !c || !el.contains(c.node)) return;
      const off = textOffsetIn(el as never, c.node as never, c.offset);
      if (off < 0) return;
      const full = el.textContent ?? "";
      const [start, end] = moveTextEdge(full, snapWordStart(full, cur.start), snapWordEnd(full, cur.end), d.edge, off);
      commit(d.edge, { start, end }, full);
    }
  }, [scroller, commit]);

  const tick = useCallback(() => {
    const d = drag.current, sc = scroller.current;
    if (!d || !sc) return;
    if (!d.moved) return void (d.raf = requestAnimationFrame(tick));
    const box = sc.getBoundingClientRect();
    const edge = Math.min(EDGE, box.height * 0.22);
    const y = d.y - d.dy; // the probe point (what is being selected), not the finger under it
    const dy = y < box.top + edge ? -Math.ceil((box.top + edge - y) / 6) : y > box.bottom - edge ? Math.ceil((y - (box.bottom - edge)) / 6) : 0;
    if (dy) { sc.scrollTop += Math.max(-24, Math.min(24, dy)); probe(); }
    d.raf = requestAnimationFrame(tick);
  }, [scroller, probe]);

  const end = useCallback((e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    cancelAnimationFrame(d.raf);
    drag.current = null;
    setDragging(null);
    try { (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId); } catch { /* already released */ }
  }, []);
  useEffect(() => () => { if (drag.current) cancelAnimationFrame(drag.current.raf); drag.current = null; }, []);

  const down = (edge: Edge) => (e: ReactPointerEvent<HTMLButtonElement>) => {
    const g = geoRef.current;
    if (!g || (e.pointerType === "mouse" && e.button !== 0)) return;
    e.preventDefault(); // no focus / native selection collapse under the press
    e.stopPropagation();
    const r = edge === "start" ? g.first : g.last;
    const ax = edge === "start" ? r.left : r.right;
    drag.current = { edge, id: e.pointerId, dx: e.clientX - ax, dy: e.clientY - (r.top + r.bottom) / 2, x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY, moved: false, raf: 0 };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    setDragging(edge);
    drag.current.raf = requestAnimationFrame(tick);
  };
  const move = (e: ReactPointerEvent) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    e.preventDefault();
    d.x = e.clientX; d.y = e.clientY;
    if (!d.moved && Math.hypot(d.x - d.x0, d.y - d.y0) > SLOP) d.moved = true;
    probe();
  };

  const keyDown = (edge: Edge) => (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    const dir = e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : 0;
    const cur = getHighlightState().highlight, sc = scroller.current;
    if (!dir || !cur || !sc) return;
    e.preventDefault();
    e.stopPropagation();
    if (cur.kind === "transcript") {
      const [g0, g1] = moveTranscriptEdge(cur.g0, cur.g1, edge, (edge === "start" ? cur.g0 : cur.g1) + dir, viewRef.current.words.text.length);
      commit(edge, { g0, g1 });
    } else {
      const el = fieldEl(sc, cur);
      if (!el) return;
      const full = el.textContent ?? "";
      const [start, end] = stepTextEdge(full, snapWordStart(full, cur.start), snapWordEnd(full, cur.end), edge, dir);
      commit(edge, { start, end }, full);
    }
    requestAnimationFrame(() => {
      const marks = [...sc.querySelectorAll<HTMLElement>(".fb-sel")];
      (edge === "start" ? marks[0] : marks[marks.length - 1])?.scrollIntoView({ block: "nearest" });
    });
  };

  if (!active || !geo) return null;
  const handle = (edge: Edge) => {
    const r = edge === "start" ? geo.first : geo.last;
    if (!(edge === "start" ? geo.vis.start : geo.vis.end)) return null;
    const x = edge === "start" ? r.left : r.right;
    const lineH = r.bottom - r.top;
    // the box (44x44) hangs off the line outwards: the start one above it, the end one below it
    const top = edge === "start" ? r.top - (HIT - 8) : r.bottom - 8;
    return (
      <button
        key={edge} type="button" className={`sp-handle ${edge}${dragging === edge ? " dragging" : ""}`}
        style={{ left: x - HIT / 2, top, ["--lh" as string]: `${lineH}px` }}
        aria-label={edge === "start" ? "Selection start: drag, or arrow keys to move by a word" : "Selection end: drag, or arrow keys to move by a word"}
        onPointerDown={down(edge)} onPointerMove={move} onPointerUp={end} onPointerCancel={end}
        onMouseDown={(e) => e.preventDefault()} onClick={(e) => e.stopPropagation()} onKeyDown={keyDown(edge)} onContextMenu={(e) => e.preventDefault()}
      ><i className="sp-handle-bar" /><i className="sp-handle-knob" /></button>
    );
  };
  return createPortal(<div className="sp-handles" data-dragging={dragging ?? undefined}>{handle("start")}{handle("end")}</div>, document.body);
}
