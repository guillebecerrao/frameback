import { useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { CloseIcon } from "./icons";
import { nextSnap, panelDomId, resolveActiveTab, snapFromDrag, tabDomId, TAP_SLOP, type SheetSnap, type SheetTabDef } from "../lib/sheet";

export type SheetTab = SheetTabDef<ReactNode>;

interface SheetProps {
  /** Accessible name of the whole sheet. */
  label: string;
  /** Stable id prefix for aria wiring. */
  id?: string;
  tabs: SheetTab[];
  snap: SheetSnap;
  onSnap: (snap: SheetSnap) => void;
  /** Controlled tab; when missing or unknown the first tab is shown. */
  activeTab?: string;
  onTab?: (id: string) => void;
  /** landscape phone: a right-hand panel (open = half or full). No resize handle: a close button and a swipe right close it. */
  side?: boolean;
}

/**
 * Bottom sheet with three heights (peek / half / full) and tabs.
 *
 * It lives in the flow of the page (the host column gives it `flex-basis` through `data-snap`),
 * so the video above it simply gets the remaining height: no overlay, no grid change to add a panel.
 * To add a panel, add an entry to `tabs`.
 */
export function Sheet({ label, id = "sheet", tabs, snap, onSnap, activeTab, onTab, side }: SheetProps) {
  const [inner, setInner] = useState<string | undefined>(undefined);
  const current = resolveActiveTab(tabs, activeTab ?? inner);
  // A panel is mounted the first time it is shown and then kept (hidden), so its scroll, filters and drafts survive tab switches.
  const visited = useRef(new Set<string>());
  if (current) visited.current.add(current.id);

  const ref = useRef<HTMLElement>(null);
  const drag = useRef<{ y: number; h: number; id: number } | null>(null);

  const pick = (tabId: string) => {
    setInner(tabId);
    onTab?.(tabId);
    if (snap === "peek") onSnap("half");
  };

  const onDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0 || !ref.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { y: e.clientY, h: ref.current.offsetHeight, id: e.pointerId };
  };
  const onMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d || !ref.current) return;
    const dy = e.clientY - d.y;
    // Follow the finger once it is clearly a drag; the page clamps the height to the room available.
    if (Math.abs(dy) > TAP_SLOP) {
      ref.current.dataset.dragging = ""; // the picture lets go of its minimum height so the sheet can follow
      ref.current.style.transition = "none";
      ref.current.style.flexBasis = `${Math.max(0, d.h - dy)}px`;
    }
  };
  const finish = (e: ReactPointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const d = drag.current;
    drag.current = null;
    if (!d || !ref.current) return;
    delete ref.current.dataset.dragging;
    ref.current.style.flexBasis = "";
    ref.current.style.transition = "";
    onSnap(cancelled ? snap : snapFromDrag(snap, e.clientY - d.y));
  };

  // Side panel: a horizontal swipe on the header closes it.
  const swipe = useRef<{ x: number; y: number } | null>(null);
  const swipeProps = side ? {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => { swipe.current = { x: e.clientX, y: e.clientY }; },
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
      const s = swipe.current;
      swipe.current = null;
      if (s && e.clientX - s.x > 50 && Math.abs(e.clientY - s.y) < 40) onSnap("peek");
    },
    onPointerCancel: () => { swipe.current = null; },
  } : {};

  return (
    <section ref={ref} className={`sheet${side ? " side" : ""}`} data-snap={snap} aria-label={label} aria-hidden={side && snap === "peek" ? true : undefined}>
      {!side && <button
        className="sheet-handle"
        aria-label={`Resize panel (${snap})`}
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={(e) => finish(e, false)}
        onPointerCancel={(e) => finish(e, true)}
        onClick={(e) => { if (e.detail === 0) onSnap(nextSnap(snap)); /* keyboard activation only: pointer taps are handled above */ }}
      >
        <span aria-hidden />
      </button>}
      <div className="sheet-tabs" role="tablist" aria-label={`${label} sections`} {...swipeProps}>
        {tabs.map((t) => (
          <button
            key={t.id}
            id={tabDomId(id, t.id)}
            role="tab"
            className={t.id === current?.id ? "on" : ""}
            aria-selected={t.id === current?.id}
            aria-controls={panelDomId(id, t.id)}
            onClick={() => pick(t.id)}
          >
            {t.label}
            {t.badge != null && t.badge !== 0 && <span className="count">{t.badge}</span>}
          </button>
        ))}
        {side && <button className="sheet-close" onClick={() => onSnap("peek")} aria-label="Close panel"><CloseIcon /></button>}
      </div>
      <div className="sheet-body">
        {tabs.map((t) => visited.current.has(t.id) && (
          <div
            key={t.id}
            id={panelDomId(id, t.id)}
            role="tabpanel"
            aria-labelledby={tabDomId(id, t.id)}
            className="sheet-panel"
            hidden={t.id !== current?.id}
          >
            {t.render()}
          </div>
        ))}
      </div>
    </section>
  );
}
