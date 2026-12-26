import { CommentIcon, SendIcon } from "./icons";

interface ActionBarProps {
  onComment: () => void;
  /** this version cannot be commented any more: why (EP-009) */
  commentOff?: string;
  onSubmit: () => void;
  canSubmit: boolean;
  /** why it is disabled, when it is not simply "already sent" (BL-100: Approved as final) */
  disabledTitle?: string;
}

/** Fixed bottom bar of the mobile layout: the two things a reviewer does most. Honors the safe-area insets in CSS. */
export function ActionBar({ onComment, commentOff, onSubmit, canSubmit, disabledTitle }: ActionBarProps) {
  return (
    <nav className="action-bar" aria-label="Review actions">
      <button className="btn primary big" onClick={onComment} disabled={!!commentOff} aria-label="Comment here" title={commentOff ?? "Comment at the playhead"}>
        <CommentIcon /> + Comment here
      </button>
      <button className="btn big" onClick={onSubmit} disabled={!canSubmit} aria-label="Submit round" title={canSubmit ? "Send everything to the agent" : disabledTitle ?? "This review was already sent"}>
        <SendIcon /> Submit round
      </button>
    </nav>
  );
}
