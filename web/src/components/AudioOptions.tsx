/**
 * BL-125 — audio files the agent offers in a thread: one row per option with play/pause, waveform, duration and label,
 * played in place. Comparing A and B is switching rows: the group shares one position, so the next option goes on from
 * where the last one was. Only one thing plays on the page (lib/audioOptions `watchSinglePlayback`).
 *
 * Each row owns an <audio>: `play()` is called inside the tap (iOS), and the other rows are already loaded when the
 * reviewer switches. Without peaks (no ffmpeg on the server, unreadable file) the wave is a plain progress bar.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Attachment } from "@core/schema";
import { api } from "../api/client";
import { TimeStore, useTime } from "../hooks/useVideo";
import { attachmentTitle, attachmentUrl } from "../lib/attachments";
import { OPTION_MEDIA_ATTR, formatDuration, formatLength, pauseOthers, startPosition, watchSinglePlayback, wavePath, type GroupedAttachment } from "../lib/audioOptions";
import { clamp } from "../lib/time";
import { CheckIcon, PauseIcon, PlayIcon } from "./icons";
import { ReplyAbout } from "./ReplyAbout";

const BUCKETS = 90;
const DRAG_PX = 4;

interface Props {
  rid: string;
  commentId: string;
  message: number;
  items: GroupedAttachment[];
  /** the agent asked for a choice: the action says "Choose" instead of "Reply" */
  asks: boolean;
  /** path of the option the human answered about last */
  answered: string | null;
  /** null = replying is not possible here */
  onReplyAbout: ((text: string, a: Attachment) => Promise<void>) | null;
}

export function AudioOptions({ rid, commentId, message, items, asks, answered, onReplyAbout }: Props) {
  const media = useRef(new Map<number, HTMLAudioElement>());
  const time = useMemo(() => new TimeStore(), []);
  const [active, setActive] = useState<number | null>(null);
  const activeRef = useRef<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [replying, setReplying] = useState<number | null>(null);

  useEffect(watchSinglePlayback, []);

  // smooth playhead; `timeupdate` alone moves it ~4 times per second
  useEffect(() => {
    if (!playing) return;
    let raf = requestAnimationFrame(function tick() {
      const el = activeRef.current != null ? media.current.get(activeRef.current) : undefined;
      if (el && el.readyState > 0 && !el.paused && !el.dataset.startAt) time.set(el.currentTime);
      raf = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(raf);
  }, [playing, time]);

  /** Put `el` at `t` now, or as soon as it knows its length (iOS loads nothing before the first tap). */
  const place = (el: HTMLAudioElement, t: number) => {
    if (el.readyState > 0) {
      delete el.dataset.startAt;
      el.currentTime = startPosition(t, el.duration);
    } else el.dataset.startAt = String(t);
  };

  const toggle = (index: number) => {
    const el = media.current.get(index);
    if (!el) return;
    if (activeRef.current === index && !el.paused) { el.pause(); return; }
    pauseOthers(el);
    if (activeRef.current !== index || el.ended || Math.abs(el.currentTime - time.get()) > 0.05) place(el, time.get());
    activeRef.current = index;
    setActive(index);
    // a refusal (file gone, format unknown) also fires `error` on the element, which the row reports
    el.play().catch(() => { if (activeRef.current === index) setPlaying(false); });
  };

  /** The position belongs to the group: it moves the option that is loaded, and the next one starts there. */
  const seek = useCallback((t: number) => {
    time.set(t);
    const el = activeRef.current != null ? media.current.get(activeRef.current) : undefined;
    if (el) place(el, t);
  }, [time]);

  const register = useCallback((index: number, el: HTMLAudioElement | null) => {
    if (el) media.current.set(index, el);
    else media.current.delete(index);
  }, []);

  return (
    <div className="ao-list" role="group" aria-label={items.length > 1 ? `${items.length} audio options` : "Audio from the agent"}>
      {items.map(({ a, index }) => (
        <Row
          key={`${a.path}-${index}`}
          a={a}
          address={`${message}/${index}`}
          src={attachmentUrl(rid, commentId, { message, index })}
          downloadUrl={attachmentUrl(rid, commentId, { message, index }, { download: true })}
          loadPeaks={() => api.attachmentWaveform(rid, commentId, { message, index }, BUCKETS)}
          time={time}
          active={active === index}
          playing={active === index && playing}
          warm={active != null}
          onElement={(el) => register(index, el)}
          onToggle={() => toggle(index)}
          onSeek={seek}
          onPlayState={(on) => { if (activeRef.current === index) setPlaying(on); }}
          onEnded={() => { if (activeRef.current === index) { setPlaying(false); time.set(0); } }}
          answered={answered === a.path}
          asks={asks}
          replying={replying === index}
          onReplying={(on) => setReplying(on ? index : null)}
          onReplyAbout={onReplyAbout}
        />
      ))}
    </div>
  );
}

interface RowProps {
  a: Attachment;
  address: string;
  src: string;
  downloadUrl: string;
  loadPeaks: () => Promise<{ peaks: number[]; duration: number } | null>;
  time: TimeStore;
  active: boolean;
  playing: boolean;
  /** an option was played: load the others so that switching is immediate */
  warm: boolean;
  onElement: (el: HTMLAudioElement | null) => void;
  onToggle: () => void;
  onSeek: (t: number) => void;
  onPlayState: (playing: boolean) => void;
  onEnded: () => void;
  answered: boolean;
  asks: boolean;
  replying: boolean;
  onReplying: (on: boolean) => void;
  onReplyAbout: Props["onReplyAbout"];
}

/** Space and Enter act on the focused control; the review shortcut (play the video) must not run too. */
const keepKeys = (e: React.KeyboardEvent) => { if (e.key === " " || e.key === "Enter") e.nativeEvent.stopPropagation(); };

function Row(p: RowProps) {
  const { a, active, playing } = p;
  const title = attachmentTitle(a);
  const rowRef = useRef<HTMLDivElement>(null);
  const mediaRef = useRef<HTMLAudioElement | null>(null);
  const [wave, setWave] = useState<{ peaks: number[]; duration: number } | null>(null);
  const [length, setLength] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const duration = length ?? wave?.duration ?? null;

  const onElement = useRef(p.onElement);
  onElement.current = p.onElement;
  const attach = useCallback((el: HTMLAudioElement | null) => { mediaRef.current = el; onElement.current(el); }, []);

  // the peaks cost a decode on the server: ask only for the rows that are seen
  const loadPeaks = useRef(p.loadPeaks);
  loadPeaks.current = p.loadPeaks;
  useEffect(() => {
    const el = rowRef.current;
    if (!el) return;
    let live = true;
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      io.disconnect();
      void loadPeaks.current().then((w) => { if (live && w?.peaks.length) setWave(w); });
    });
    io.observe(el);
    return () => { live = false; io.disconnect(); };
  }, [p.src]);

  const onMetadata = () => {
    const el = mediaRef.current!;
    if (Number.isFinite(el.duration)) setLength(el.duration);
    if (el.dataset.startAt) {
      const t = startPosition(Number(el.dataset.startAt), el.duration);
      delete el.dataset.startAt;
      if (t > 0) el.currentTime = t;
    }
  };

  return (
    <div ref={rowRef} className={`ao-row${active ? " active" : ""}${p.answered ? " answered" : ""}`} data-audio-option={p.address} data-playing={playing || undefined}>
      <audio
        ref={attach} src={p.src} preload={p.warm ? "auto" : "metadata"} {...{ [OPTION_MEDIA_ATTR]: "" }}
        onLoadedMetadata={onMetadata}
        onPlay={() => p.onPlayState(true)}
        onPause={() => p.onPlayState(false)}
        onEnded={p.onEnded}
        onError={() => { setFailed(true); p.onPlayState(false); }}
      />
      <button
        type="button" className="ao-play" onClick={p.onToggle} onKeyDown={keepKeys} disabled={failed}
        aria-label={`${playing ? "Pause" : "Play"} ${title}`} title={playing ? "Pause" : "Play"}
      >
        {playing ? <PauseIcon /> : <PlayIcon />}
      </button>
      <div className="ao-main">
        <div className="ao-head">
          <span className="ao-label" title={a.path}>{title}</span>
          {p.answered && <span className="ao-answered"><CheckIcon /> Your answer</span>}
          {!failed && <Clock time={p.time} duration={duration} active={active} />}
        </div>
        {failed ? (
          <p className="ao-failed small">Cannot be played here. <a href={p.downloadUrl} download>Download it</a></p>
        ) : (
          <Wave title={title} peaks={wave?.peaks ?? null} duration={duration} time={p.time} active={active} onSeek={p.onSeek} onToggle={p.onToggle} />
        )}
      </div>
      {p.onReplyAbout && !p.replying && (
        <button type="button" className="btn small ao-choose" onClick={() => p.onReplying(true)} onKeyDown={keepKeys} aria-label={`${p.asks ? "Choose" : "Reply about"} ${title}`} data-choose>
          {p.asks ? "Choose" : "Reply"}
        </button>
      )}
      {p.onReplyAbout && p.replying && (
        <ReplyAbout
          a={a} startOpen initialText={p.asks ? "I choose this one." : ""} onCancel={() => p.onReplying(false)}
          onSend={async (text) => { await p.onReplyAbout!(text, a); p.onReplying(false); }}
        />
      )}
    </div>
  );
}

/** Length of the file; the active option shows the position too. Next to the label, so every wave has the same width. */
function Clock({ time, duration, active }: { time: TimeStore; duration: number | null; active: boolean }) {
  const t = useTime(time);
  return <span className="ao-time mono">{active ? `${formatDuration(duration ? clamp(t, 0, duration) : t)} / ` : ""}{formatLength(duration)}</span>;
}

interface WaveProps {
  title: string;
  peaks: number[] | null;
  duration: number | null;
  time: TimeStore;
  active: boolean;
  onSeek: (t: number) => void;
  onToggle: () => void;
}

/**
 * The wave (or a plain bar) with the group's position. Pointer: tap or drag sideways; a vertical swipe still scrolls the
 * thread. Keyboard and screen readers: a range input, which iOS would not let a finger tap on its track.
 */
function Wave({ title, peaks, duration, time, active, onSeek, onToggle }: WaveProps) {
  const t = useTime(time);
  const d = useMemo(() => (peaks ? wavePath(peaks) : ""), [peaks]);
  const drag = useRef<{ id: number; x: number; moved: boolean } | null>(null);
  const at = duration ? clamp(t, 0, duration) : 0;
  const ratio = duration ? at / duration : 0;
  const seekTo = (e: { clientX: number; currentTarget: HTMLElement }) => {
    const r = e.currentTarget.getBoundingClientRect();
    if (duration && r.width) onSeek(clamp((e.clientX - r.left) / r.width, 0, 1) * duration);
  };
  const svg = (cls: string, style?: React.CSSProperties) => (
    <svg className={cls} style={style} viewBox={`0 0 ${peaks!.length} 100`} preserveAspectRatio="none" aria-hidden><path d={d} /></svg>
  );
  return (
    <div
      className={`ao-wave${peaks ? "" : " plain"}`}
      onPointerDown={(e) => { if (e.button === 0) drag.current = { id: e.pointerId, x: e.clientX, moved: false }; }}
      onPointerMove={(e) => {
        const g = drag.current;
        if (!g || g.id !== e.pointerId) return;
        if (!g.moved && Math.abs(e.clientX - g.x) < DRAG_PX) return;
        if (!g.moved) { g.moved = true; e.currentTarget.setPointerCapture(e.pointerId); }
        seekTo(e);
      }}
      onPointerUp={() => { drag.current = null; }}
      onPointerCancel={() => { drag.current = null; }}
      onClick={seekTo}
    >
      {peaks ? (
        <>{svg("ao-bars")}{svg("ao-bars on", { clipPath: `inset(0 ${(1 - ratio) * 100}% 0 0)` })}</>
      ) : (
        <span className="ao-bar" aria-hidden><span style={{ width: `${ratio * 100}%` }} /></span>
      )}
      {duration != null && (active || t > 0) && <span className="ao-head-line" style={{ left: `${ratio * 100}%` }} aria-hidden />}
      <input
        type="range" min={0} max={duration ?? 0} step={0.1} value={at} disabled={!duration}
        aria-label={`Position in ${title}`} aria-valuetext={`${formatDuration(at)} of ${formatLength(duration)}`}
        onChange={(e) => onSeek(Number(e.target.value))}
        onKeyDown={(e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); onToggle(); } }}
      />
    </div>
  );
}
