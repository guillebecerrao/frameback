/**
 * BL-114: a request's live state where it was made — Sent → Received → Done (note + what was delivered) or Declined
 * (note) — and the notice shown before sending an ask that is already open. Used by Publish's "Ask the agent", the
 * project's request sheet and the covers review's "Ask for variants". Read only: nothing here starts or runs anything.
 */
import type { AgentRequestView } from "@core/api";
import type { Delivery } from "../lib/agentRequests";
import { onLinkClick } from "../lib/routes";
import { LIVE_LABEL, liveLine, stepOf, type LiveStep } from "../lib/requestLive";

const STEPS: LiveStep[] = ["sent", "received", "done"];

/** One request: the three-step track, its line, and the delivery when there is one. */
export function LiveRequestItem({ id, title, step, line, delivery, highlight, meta }: {
  id: string;
  title: string;
  step: LiveStep;
  line: string;
  delivery?: Delivery | null;
  highlight?: boolean;
  meta?: string | null;
}) {
  const last = step === "declined" ? "declined" : "done";
  const at = step === "declined" ? 2 : STEPS.indexOf(step);
  return (
    <li className={`live-req live-req--${step}${highlight ? " is-highlight" : ""}`} data-live-req={id} data-step={step}>
      <div className="live-req-head">
        <strong className="live-req-title">{title}</strong>
        <span className={`review-chip live-req-chip live-req-chip--${step}`}>{LIVE_LABEL[step]}</span>
      </div>
      {step !== "unknown" && (
        <ol className="live-req-track" aria-label={`State: ${LIVE_LABEL[step]}`}>
          {(["sent", "received", last] as LiveStep[]).map((s, i) => (
            <li key={s} className={i < at ? "past" : i === at ? "now" : "next"} aria-current={i === at ? "step" : undefined}>{LIVE_LABEL[s]}</li>
          ))}
        </ol>
      )}
      <p className={`live-req-line small${step === "done" || step === "declined" ? "" : " muted"}`} role={step === "sent" ? undefined : "status"}>{line}</p>
      {meta && <p className="muted small live-req-meta">{meta}</p>}
      {delivery && (
        <p className="live-req-delivery">
          <a className="btn small primary" href={delivery.href} onClick={(e) => onLinkClick(e, delivery.href)}>Open {delivery.label}</a>
        </p>
      )}
    </li>
  );
}

/** Request files, each with its live state. `listening` decides what Sent says. */
export function LiveRequestList({ list, listening, title, delivery, highlightId, label, meta }: {
  list: AgentRequestView[];
  listening: boolean | null;
  title: (r: AgentRequestView) => string;
  delivery?: (r: AgentRequestView) => Delivery | null;
  highlightId?: string | null;
  label: string;
  meta?: (r: AgentRequestView) => string | null;
}) {
  if (!list.length) return null;
  return (
    <ul className="live-req-list" aria-label={label} aria-live="polite">
      {list.map((r) => {
        const step = stepOf(r.state);
        return (
          <LiveRequestItem
            key={r.id} id={r.id} title={title(r)} step={step}
            line={liveLine(step, listening, r.note)}
            delivery={delivery ? delivery(r) : null}
            highlight={highlightId === r.id}
            meta={meta ? meta(r) : null}
          />
        );
      })}
    </ul>
  );
}

/** Before sending: the same ask is already open. Default = do not duplicate ("See that request" is primary). */
export function DuplicateNotice({ title, step, line, onSee, onAnyway, busy }: {
  title: string;
  step: LiveStep;
  line: string;
  onSee: () => void;
  onAnyway: () => void;
  busy?: boolean;
}) {
  return (
    <div className="live-dup" role="alertdialog" aria-label="The same request is already open" data-live-dup>
      <p className="live-dup-lead"><strong>You already asked for this.</strong> It is still open:</p>
      <ul className="live-req-list">
        <LiveRequestItem id="dup" title={title} step={step} line={line} />
      </ul>
      <div className="live-dup-actions">
        <button type="button" className="btn primary" onClick={onSee} autoFocus data-see-request>See that request</button>
        <button type="button" className="btn" onClick={onAnyway} disabled={busy} data-send-anyway>{busy ? "Sending…" : "Send another anyway"}</button>
      </div>
    </div>
  );
}
