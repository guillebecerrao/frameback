import type { Comment } from "@core/schema";
import { isAccepted, wordDiff } from "../lib/script-proposals";
import { CheckIcon } from "./icons";

/**
 * A script change proposal (BL-041): a compact word diff (removed text struck, added text highlighted) with Accept.
 * Shared by the script pane (in place, under the object it changes) and the comment card. Plain text only: every
 * string is a React text node.
 */
export function ProposalView({ comment: c, where, canAccept, lockedReason, outdated, onAccept, onShowComment }: {
  comment: Comment;
  where: "script" | "card";
  /** Accept is offered (current proposal, review not past delivery, not a read-only version) */
  canAccept: boolean;
  /** why Accept is not offered, shown instead of it (e.g. the review is delivered) */
  lockedReason?: string | null;
  /** the proposal is about another script version (carried comment): no Accept */
  outdated?: boolean;
  onAccept?: (id: string, revision: number) => void;
  /** script pane only: show the comment in the panel (to keep discussing it) */
  onShowComment?: (id: string) => void;
}) {
  const p = c.agent.proposal;
  if (!p) return null;
  const accepted = isAccepted(c);
  const parts = wordDiff(p.before, p.after);
  const num = c.id.replace(/^c-0*/, "");
  return (
    <div
      className={`sp-prop${accepted ? " accepted" : ""}${outdated ? " outdated" : ""} where-${where}`}
      data-proposal={c.id} data-proposal-revision={p.revision} role="group"
      aria-label={`Suggested script change${where === "script" ? ` from comment ${num}` : ""}`}
    >
      <div className="sp-prop-head">
        <span className="sp-prop-tag">Suggested change</span>
        {where === "script" && (
          <button type="button" className="link small sp-prop-from" onClick={() => onShowComment?.(c.id)} title="Show the comment">#{num}</button>
        )}
        {p.revision > 1 && <span className="muted small">rev {p.revision}</span>}
        <span className="spacer" />
        {accepted && <span className="sp-prop-accepted" data-accepted><CheckIcon /> Accepted · in the next version</span>}
      </div>
      <p className="sp-prop-diff">
        {parts.map((d, i) =>
          d.type === "same" ? <span key={i}>{d.text}</span>
            : d.type === "del" ? <del key={i} className="sp-prop-del">{d.text}</del>
              : <ins key={i} className="sp-prop-ins">{d.text}</ins>,
        )}
        {p.before === "" && <span className="muted small"> (addition)</span>}
      </p>
      {outdated && <p className="muted small sp-prop-note">Proposed for another script version: the next version already took it into account.</p>}
      {!accepted && !outdated && (canAccept || lockedReason || (where === "script" && onShowComment)) && (
        <div className="sp-prop-actions">
          {canAccept && onAccept && (
            <button type="button" className="btn small ok sp-prop-accept" onClick={() => onAccept(c.id, p.revision)}>
              <CheckIcon /> Accept
            </button>
          )}
          {!canAccept && lockedReason && <span className="muted small">{lockedReason}</span>}
          {where === "script" && onShowComment && (
            <button type="button" className="btn small sp-prop-discuss" onClick={() => onShowComment(c.id)}>Discuss</button>
          )}
        </div>
      )}
    </div>
  );
}
