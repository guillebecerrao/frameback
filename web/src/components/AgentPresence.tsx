/** "Agent listening · read up to your last comment" / "No agent listening" / warnings (BL-077). */
import type { ReviewPresence } from "@core/api";
import { presenceView } from "../lib/presence";

export function AgentPresence({ presence, compact, inline }: {
  presence: ReviewPresence | null;
  /** phone top bar: short pill, the sentence lives in the overflow menu */
  compact?: boolean;
  /** a full-width line (menu, dialog) instead of a pill */
  inline?: boolean;
}) {
  if (!presence) return null;
  const v = presenceView(presence);
  const title = v.hint ? `${v.long}. ${v.hint}` : v.long;
  return (
    <span className={`presence tone-${v.tone}${inline ? " inline" : ""}`} title={title} role="status" aria-label={v.long} data-presence={presence.attention ?? presence.status}>
      <i aria-hidden />
      <span className="presence-text">{compact && !inline ? v.short : v.long}</span>
      {inline && v.hint && <span className="presence-hint">{v.hint}</span>}
    </span>
  );
}
