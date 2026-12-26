/** What the agent-presence indicator says (BL-077). Pure: the hook fetches, this decides the words and the tone. */
import type { ReviewPresence } from "@core/api";

export type PresenceTone = "ok" | "idle" | "warn";

export interface PresenceView {
  tone: PresenceTone;
  /** pill text on the phone */
  short: string;
  /** full sentence (desktop pill, phone menu, tooltip) */
  long: string;
  /** extra help for the tooltip */
  hint: string | null;
}

const HOW_TO_LISTEN = "An agent listens with: frameback watch <video> --json (or the MCP tool frameback_wait_for_events).";

const lastWhat = (p: ReviewPresence) => (p.lastHuman?.type === "review.submitted" ? "your submit" : "your last comment");

export function presenceView(p: ReviewPresence): PresenceView {
  const n = p.unread.count;
  const unreadWhat = p.unread.includesSubmit ? "your submit" : n === 1 ? "your last comment" : `your last ${n} comments`;
  switch (p.attention) {
    case "unread_submit":
    case "unread_comments":
      return {
        tone: "warn",
        short: p.status === "listening" ? "Agent behind" : "Unread",
        long: p.status === "listening" ? `Agent listening but hasn't read ${unreadWhat}` : `Agent hasn't read ${unreadWhat} · no agent listening`,
        hint: p.status === "listening" ? "The agent's listener is running but stuck; check its session." : HOW_TO_LISTEN,
      };
    case "submit_not_acted":
      return {
        tone: "warn",
        short: "Stalled",
        long: "Your submit reached a listener that stopped · the agent hasn't acted on it",
        hint: "The agent's session may have missed it. Ask it to pick up the review (state is still “Sent to agent”).",
      };
  }
  const caughtUp = p.lastHuman !== null && p.readSeq !== null && p.readSeq >= p.lastHuman.seq;
  if (p.status === "listening") {
    return {
      tone: "ok",
      short: "Agent",
      long: !p.lastHuman ? "Agent listening" : caughtUp ? `Agent listening · read up to ${lastWhat(p)}` : "Agent listening · reading…",
      hint: null,
    };
  }
  if (p.status === "unknown") {
    return {
      tone: "idle",
      short: "Agent?",
      long: caughtUp ? `Agent read up to ${lastWhat(p)}` : "An agent watched this review",
      hint: "Older watcher: Frameback can't tell whether it is still running.",
    };
  }
  return {
    tone: "idle",
    short: "No agent",
    long: caughtUp ? `No agent listening · the last one read up to ${lastWhat(p)}` : "No agent listening",
    hint: HOW_TO_LISTEN,
  };
}
