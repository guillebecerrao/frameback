/**
 * BL-176 — the volume of one audio track: a small button with its value that opens a slider (whole dB, on top of the
 * producer's own levels). The value is sent when the slider is let go, or a moment after the last key.
 */
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import type { LiveTrackView } from "@core/api";
import type { Volumes } from "../hooks/useVolumes";
import { formatDb, VOLUME_MAX, VOLUME_MIN } from "../lib/volume";

const KEY_PAUSE_MS = 600;
const POP_H = 108;

/** The popover lives in <body>, but React still bubbles its events to the lane or strip it came from: keep them. */
const keep = (e: SyntheticEvent) => e.stopPropagation();

export function VolumeControl({ track, volumes, phone }: { track: LiveTrackView; volumes: Volumes; phone?: boolean }) {
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState<CSSProperties | null>(null);
  if (track.volume === undefined) return null; // the server cannot change it
  const db = volumes.value(track);
  const title = track.on
    ? `${track.label} volume: ${formatDb(db)}, added to the producer's own levels`
    : `${track.label} is off: turn it on to change its volume`;
  const toggle = () => {
    if (open) return setOpen(null);
    const r = button.current!.getBoundingClientRect();
    // phone: CSS docks it at the bottom, under a thumb and away from the transport
    setOpen(phone ? {} : { left: r.right + 8, top: Math.max(8, Math.min(r.top + r.height / 2 - POP_H / 2, window.innerHeight - POP_H - 8)) });
  };
  return (
    <>
      <button
        ref={button} type="button" className={`vol-btn${phone ? " phone" : ""}${db ? " set" : ""}`} disabled={!track.on} title={title} aria-label={title}
        aria-haspopup="dialog" aria-expanded={!!open} data-volume={track.id}
        onPointerDown={keep} onPointerUp={keep} onClick={(e) => { e.stopPropagation(); toggle(); }}
      >{formatDb(db)}</button>
      {open && track.on && createPortal(
        <VolumePopover
          label={track.label} db={db} style={open} phone={phone} button={button} onSet={(v) => volumes.set(track, v)} onClose={() => setOpen(null)}
        />,
        document.body,
      )}
    </>
  );
}

function VolumePopover({ label, db, style, phone, button, onSet, onClose }: {
  label: string; db: number; style: CSSProperties; phone?: boolean; button: React.RefObject<HTMLButtonElement | null>;
  onSet: (db: number) => void; onClose: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const slider = useRef<HTMLInputElement>(null);
  /** where the slider is while it moves; null = what `db` says */
  const [moving, setMoving] = useState<number | null>(null);
  const pending = useRef<number | null>(null);
  const held = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latest = useRef({ db, onSet, onClose });
  latest.current = { db, onSet, onClose };

  const commit = () => {
    clearTimeout(timer.current);
    held.current = false;
    const v = pending.current;
    pending.current = null;
    setMoving(null);
    if (v != null && v !== latest.current.db) latest.current.onSet(v);
  };

  const latestCommit = useRef(commit);
  latestCommit.current = commit;

  useEffect(() => {
    slider.current?.focus({ preventScroll: true });
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (root.current?.contains(t) || button.current?.contains(t)) return;
      latest.current.onClose();
      // focus goes back to the button unless the click took it somewhere else
      setTimeout(() => { if (!document.activeElement || document.activeElement === document.body) button.current?.focus({ preventScroll: true }); });
    };
    document.addEventListener("pointerdown", down, true);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      commit(); // closed before the pause ran out: still sent
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const key = (e: KeyboardEvent) => {
    e.stopPropagation(); // the page's shortcuts (Esc, space, arrows) are not for this
    if (e.key !== "Escape") return;
    e.preventDefault();
    onClose();
    button.current?.focus({ preventScroll: true });
  };
  const shown = moving ?? db;
  return (
    <div
      ref={root} className={`vol-pop${phone ? " phone" : ""}`} style={style} role="dialog" aria-label={`${label} volume`}
      onKeyDown={key} onClick={keep} onPointerDown={keep} onPointerMove={keep} onPointerUp={keep} onPointerCancel={keep}
    >
      <div className="vol-head"><strong>{label}</strong><output>{formatDb(shown)}</output></div>
      <input
        ref={slider} type="range" min={VOLUME_MIN} max={VOLUME_MAX} step={1} value={shown} aria-label={`${label} volume`} aria-valuetext={formatDb(shown)}
        onChange={(e) => {
          const v = Number(e.target.value);
          pending.current = v;
          setMoving(v);
          clearTimeout(timer.current);
          if (!held.current) timer.current = setTimeout(commit, KEY_PAUSE_MS);
        }}
        // WebKit takes the focus away on a press: that is not leaving it, and it has to come back for Escape
        onPointerDown={() => {
          held.current = true;
          clearTimeout(timer.current);
          const release = () => {
            window.removeEventListener("pointerup", release, true);
            window.removeEventListener("pointercancel", release, true);
            latestCommit.current();
            slider.current?.focus({ preventScroll: true });
          };
          window.addEventListener("pointerup", release, true);
          window.addEventListener("pointercancel", release, true);
        }}
        onBlur={() => { if (!held.current) commit(); }}
      />
      <div className="vol-foot">
        <span>On top of the producer's levels</span>
        <button type="button" className="btn small" disabled={shown === 0} onClick={() => { pending.current = 0; commit(); slider.current?.focus(); }}>Reset</button>
      </div>
    </div>
  );
}
