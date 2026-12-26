/**
 * BL-089 — files the agent delivered in a thread: thumbnails (image, video poster), a compare grid when there are
 * several, players for audio (BL-125, AudioOptions.tsx), rows for text / PDF / other, and a viewer over the review that reuses the Files preview pane (Download, Save
 * to phone) with "Reply to the agent about this file". Closing the viewer goes back to the thread.
 *
 * Names, labels and text are rendered as text (React escapes); the bytes come from the review's attachment route, which
 * re-validates every path and applies the Files content policy.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Attachment, ThreadMessage } from "@core/schema";
import { useMediaQuery } from "../hooks/useMediaQuery";
import { usePhoneLayout } from "../hooks/usePhoneLayout";
import { COARSE_QUERY, MOBILE_QUERY } from "../lib/layout";
import { canShareFileType, type ShareNavigator } from "../lib/files";
import { attachmentEntry, attachmentName, attachmentTitle, attachmentUrl, thumbKind, type AttachmentAddress } from "../lib/attachments";
import { attachmentGroup, groupAttachments, itemsOf, type GroupedAttachment } from "../lib/audioOptions";
import { AudioOptions } from "./AudioOptions";
import { Preview } from "./FilesView";
import { CloseIcon } from "./icons";
import { ReplyAbout } from "./ReplyAbout";

const CARD_GLYPH: Record<string, string> = { text: "≡", pdf: "⎙", audio: "♪", video: "▶", image: "◩", other: "◇" };
const extLabel = (a: Attachment) => (attachmentName(a).split(".").pop() ?? "").toUpperCase();

// ------------------------------------------------------------------ thumbs ----

export function Thumb({ rid, commentId, at, a, onOpen, big }: { rid: string; commentId: string; at: AttachmentAddress; a: Attachment; onOpen: () => void; big?: boolean }) {
  const kind = thumbKind(a);
  const src = attachmentUrl(rid, commentId, at);
  const [broken, setBroken] = useState(false);
  const title = attachmentTitle(a);
  return (
    <button type="button" className={`att-thumb att-k-${kind}${big ? " att-big" : ""}`} onClick={onOpen} title={a.path} aria-label={`Open ${title}`} data-attachment={a.path}>
      <span className="att-media">
        {kind === "image" && !broken && <img src={src} alt="" loading="lazy" onError={() => setBroken(true)} />}
        {kind === "video" && !broken && <video src={`${src}#t=0.1`} muted playsInline preload="metadata" onError={() => setBroken(true)} />}
        {(kind === "card" || broken) && (
          <span className="att-card">
            <span className="att-glyph" aria-hidden>{CARD_GLYPH[a.kind ?? "other"] ?? "◇"}</span>
            <span className="att-ext">{broken ? "missing" : extLabel(a) || "FILE"}</span>
          </span>
        )}
        {kind === "video" && !broken && <span className="att-play" aria-hidden>▶</span>}
      </span>
      <span className="att-label">{title}</span>
    </button>
  );
}

/** A text, PDF or other file: a row with its name that opens the preview (nothing to show in a thumbnail). */
function FileRow({ a, onOpen }: { a: Attachment; onOpen: () => void }) {
  const title = attachmentTitle(a);
  return (
    <button type="button" className="att-file" onClick={onOpen} title={a.path} aria-label={`Open ${title}`} data-attachment={a.path}>
      <span className="att-glyph" aria-hidden>{CARD_GLYPH[a.kind ?? "other"] ?? "◇"}</span>
      <span className="att-file-name">{title}</span>
      <span className="att-ext">{extLabel(a) || "FILE"}</span>
    </button>
  );
}

interface ThreadAttachmentsProps {
  rid: string;
  commentId: string;
  message: number;
  items: Attachment[];
  onOpen: (at: AttachmentAddress | "compare") => void;
  /** the agent asked for a choice with this message */
  asks?: boolean;
  /** path of the file of this message the human answered about last */
  answered?: string | null;
  /** null = replying is not possible here */
  onReplyAbout: ViewerProps["onReplyAbout"];
}

/**
 * The attachments of one agent message, in the thread, each drawn by what it is (BL-125): images and videos as
 * thumbnails (several = a compare grid with a "Compare" view), audio as players in place, the rest as file rows.
 */
export function ThreadAttachments({ rid, commentId, message, items, onOpen, asks = false, answered = null, onReplyAbout }: ThreadAttachmentsProps) {
  return (
    <div className="att-block">
      {groupAttachments(items).map(({ group, items: some }) => {
        if (group === "audio") {
          return <AudioOptions key={group} rid={rid} commentId={commentId} message={message} items={some} asks={asks} answered={answered} onReplyAbout={onReplyAbout} />;
        }
        if (group === "file") {
          return <div key={group} className="att-files">{some.map(({ a, index }) => <FileRow key={`${a.path}-${index}`} a={a} onOpen={() => onOpen({ message, index })} />)}</div>;
        }
        return (
          <div key={group} className={`att-visuals${some.length > 1 ? " several" : ""}`}>
            <div className={`att-grid n${Math.min(some.length, 4)}`}>
              {some.map(({ a, index }) => (
                <Thumb key={`${a.path}-${index}`} rid={rid} commentId={commentId} at={{ message, index }} a={a} onOpen={() => onOpen({ message, index })} />
              ))}
            </div>
            {some.length > 1 && (
              <button type="button" className="link small att-compare-btn" onClick={() => onOpen("compare")} data-compare>
                Compare {some.length} side by side
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** The chip on a human message that was about one attachment. */
export function AboutChip({ label, onOpen }: { label: string; onOpen?: () => void }) {
  return (
    <button type="button" className="att-about" onClick={onOpen} disabled={!onOpen} title="The file this reply is about">
      <span aria-hidden>↳</span> About <b>{label}</b>
    </button>
  );
}

// ------------------------------------------------------------------ viewer ----

export type ViewerTarget = { message: number; index: number } | { message: number; compare: true };

interface ViewerProps {
  rid: string;
  commentId: string;
  thread: ThreadMessage[];
  target: ViewerTarget;
  onTarget: (t: ViewerTarget) => void;
  onClose: () => void;
  /** null = replying is not possible here */
  onReplyAbout: ((text: string, a: Attachment) => Promise<void>) | null;
}

const makeFile = (name: string, type: string) => new File([], name, { type });

/** The attachment viewer over the review: one file in the Files preview pane, or the compare grid of a message. */
export function AttachmentViewer({ rid, commentId, thread, target, onTarget, onClose, onReplyAbout }: ViewerProps) {
  const coarse = useMediaQuery(COARSE_QUERY);
  const narrow = useMediaQuery(MOBILE_QUERY);
  const { landscape } = usePhoneLayout();
  const phone = coarse && (narrow || landscape);
  const canShareFiles = useMemo(() => typeof navigator !== "undefined" && canShareFileType(navigator as ShareNavigator, "clip.mp4", makeFile), []);
  const items = thread[target.message]?.attachments ?? [];
  // the arrows and the comparison stay within what is seen here: audio is played in the thread, not compared as pictures
  const visual = itemsOf(items, "visual");
  const open = "compare" in target ? null : items[target.index];
  const siblings = open ? itemsOf(items, attachmentGroup(open)) : [];
  const pos = "compare" in target ? -1 : siblings.findIndex((x) => x.index === target.index);
  const compared = visual.length > 1 && visual.some((x) => x.index === siblings[pos]?.index);
  const step = (by: number) => (siblings[pos + by] ? () => onTarget({ message: target.message, index: siblings[pos + by].index }) : undefined);

  useEffect(() => {
    // the review behind keeps its scroll position; the page itself must not scroll under the viewer
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { document.body.style.overflow = prev; };
  }, []);

  const content =
    "compare" in target ? (
      <CompareGrid rid={rid} commentId={commentId} message={target.message} items={visual} phone={phone} onOpen={(index) => onTarget({ message: target.message, index })} onClose={onClose} />
    ) : (
      <OneFile
        key={`${target.message}/${target.index}`}
        rid={rid} commentId={commentId} at={target} a={items[target.index]} phone={phone} landscape={phone && landscape}
        env={{ coarse, canShareFiles }}
        onClose={compared ? () => onTarget({ message: target.message, compare: true }) : onClose}
        closeLabel={compared ? "Back to the comparison" : "Back to the thread"}
        onPrev={step(-1)}
        onNext={step(1)}
        onReplyAbout={onReplyAbout}
        onDone={onClose}
      />
    );
  if (!items.length || (!("compare" in target) && !items[target.index])) return null;
  return createPortal(
    <div className={`att-layer${phone ? " att-layer--phone" : ""}`} role="dialog" aria-modal="true" aria-label="Files from the agent" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      {content}
    </div>,
    document.body,
  );
}

function CompareGrid({ rid, commentId, message, items, phone, onOpen, onClose }: { rid: string; commentId: string; message: number; items: GroupedAttachment[]; phone: boolean; onOpen: (index: number) => void; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <section className={`att-compare${phone ? " att-compare--phone" : ""}`} aria-label="Compare the files">
      <div className="files-preview-bar">
        <button ref={closeRef} type="button" className="files-icon-btn" onClick={onClose} aria-label="Back to the thread" title="Back to the thread"><CloseIcon /></button>
        <span className="files-preview-name">Compare · {items.length} files</span>
      </div>
      <div className={`att-compare-grid cols-${items.length <= 2 ? items.length : items.length === 4 ? 2 : 3}`}>
        {items.map(({ a, index }) => (
          <Thumb key={`${a.path}-${index}`} big rid={rid} commentId={commentId} at={{ message, index }} a={a} onOpen={() => onOpen(index)} />
        ))}
      </div>
      <p className="att-compare-hint muted small">Tap one to see it full size, download it or answer the agent about it.</p>
    </section>
  );
}

interface OneFileProps {
  rid: string;
  commentId: string;
  at: AttachmentAddress;
  a: Attachment;
  phone: boolean;
  landscape: boolean;
  env: { coarse: boolean; canShareFiles: boolean };
  onClose: () => void;
  closeLabel: string;
  onPrev?: () => void;
  onNext?: () => void;
  onReplyAbout: ViewerProps["onReplyAbout"];
  onDone: () => void;
}

function OneFile({ rid, commentId, at, a, phone, landscape, env, onClose, closeLabel, onPrev, onNext, onReplyAbout, onDone }: OneFileProps) {
  const src = attachmentUrl(rid, commentId, at);
  const [facts, setFacts] = useState<{ size: number | null; mtime: string | null }>({ size: null, mtime: null });
  useEffect(() => {
    // size and date for the facts (and the text-preview / save-to-phone limits)
    let live = true;
    fetch(src, { method: "HEAD", cache: "no-store" }).then(
      (r) => {
        if (!live || !r.ok) return;
        const size = Number(r.headers.get("content-length"));
        const lm = r.headers.get("last-modified");
        setFacts({ size: Number.isFinite(size) ? size : null, mtime: lm ? new Date(lm).toISOString() : null });
      },
      () => undefined,
    );
    return () => { live = false; };
  }, [src]);
  const entry = attachmentEntry(a, facts);
  return (
    <Preview
      projectPath=""
      entry={entry}
      phone={phone}
      landscape={landscape}
      env={env}
      onClose={onClose}
      closeLabel={closeLabel}
      onPrev={onPrev}
      onNext={onNext}
      src={src}
      downloadUrl={attachmentUrl(rid, commentId, at, { download: true })}
      extra={
        <>
          {a.label && <p className="att-caption"><span className="muted">Agent:</span> {a.label}</p>}
          {onReplyAbout && <ReplyAbout a={a} onSend={async (text) => { await onReplyAbout(text, a); onDone(); }} />}
        </>
      }
    />
  );
}
