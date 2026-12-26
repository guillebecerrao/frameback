/** BL-089 / BL-125 — "reply to the agent about this file": used by the viewer and by each audio option. */
import { useState } from "react";
import type { Attachment } from "@core/schema";
import { attachmentTitle } from "../lib/attachments";

interface Props {
  a: Attachment;
  onSend: (text: string) => Promise<void>;
  /** show the form at once (the caller has its own button); `onCancel` then closes it */
  startOpen?: boolean;
  initialText?: string;
  onCancel?: () => void;
}

export function ReplyAbout({ a, onSend, startOpen = false, initialText = "", onCancel }: Props) {
  const [open, setOpen] = useState(startOpen);
  const [text, setText] = useState(initialText);
  const cancel = () => { setOpen(false); onCancel?.(); };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!open) {
    return (
      <button type="button" className="files-btn att-reply-btn" onClick={() => setOpen(true)} data-reply-about>
        Reply to the agent about this file
      </button>
    );
  }
  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSend(t);
    } catch (e) {
      setError((e as Error)?.message ?? "Could not send.");
      setBusy(false);
    }
  };
  return (
    <div className="att-reply">
      <p className="small muted">About <b>{attachmentTitle(a)}</b></p>
      <textarea
        value={text} rows={2} autoFocus placeholder="e.g. I'll keep this one, more contrast" aria-label={`Reply to the agent about ${attachmentTitle(a)}`}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") e.nativeEvent.stopPropagation(); // the caret, not the next file
          if (e.key === "Escape") { e.nativeEvent.stopPropagation(); cancel(); }
          if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); }
        }}
      />
      <div className="att-reply-row">
        <button type="button" className="btn small" onClick={cancel} disabled={busy}>Cancel</button>
        <button type="button" className="btn small primary" onClick={() => void send()} disabled={!text.trim() || busy} data-send-about>{busy ? "Sending…" : "Send"}</button>
      </div>
      {error && <p className="files-hint files-hint--error" role="alert">{error}</p>}
    </div>
  );
}
