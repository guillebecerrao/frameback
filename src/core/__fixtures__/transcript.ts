/**
 * Synthetic two-speaker conversation (BL-119): a `words` track with `meta.speaker` ("host" / "guest"), turns of a few
 * sentences each, about 2.5 words per second. Generic text only (this repository is public).
 */
import type { Timeline, TimelineItem } from "../schema.js";

const VOCAB = [
  "the", "edit", "starts", "with", "a", "question", "about", "how", "we", "review", "each", "cut", "and", "why",
  "it", "takes", "three", "rounds", "every", "time", "so", "today", "let's", "talk", "through", "what", "changed",
];

export interface ConversationOptions {
  /** total length in seconds (default 120) */
  seconds?: number;
  /** words per turn (default 24) */
  turnWords?: number;
  /** speaker values written in `meta.speaker` */
  speakers?: [string, string];
  /** top-level `speakers` label map of the timeline (PROTOCOL §6) */
  labels?: Record<string, { label: string }>;
}

/** Word i of the conversation is VOCAB[i % n], except the first word of each turn, which is "turn<k>". */
export function conversationTimeline(opts: ConversationOptions = {}): Timeline {
  const seconds = opts.seconds ?? 120;
  const turnWords = opts.turnWords ?? 24;
  const [a, b] = opts.speakers ?? ["host", "guest"];
  const items: TimelineItem[] = [];
  let t = 0.5, i = 0, turn = 0;
  while (t < seconds - 1) {
    const speaker = turn % 2 === 0 ? a : b;
    for (let k = 0; k < turnWords && t < seconds - 1; k++, i++) {
      const word = k === 0 ? `turn${turn}` : VOCAB[i % VOCAB.length];
      const label = k === turnWords - 1 ? `${word}.` : word;
      items.push({ id: `word:${i}`, type: "word", start: round(t), end: round(t + 0.32), label, meta: { speaker } });
      t += 0.4;
    }
    t += 0.6; // a breath between turns
    turn++;
  }
  return {
    schemaVersion: 1,
    duration: seconds,
    ...(opts.labels ? { speakers: opts.labels } : {}),
    tracks: [
      { id: "cuts", label: "Cuts", kind: "segments", items: [{ id: "range:0", type: "range", start: 0, end: seconds, label: "conversation" }] },
      { id: "words", label: "Words", kind: "segments", items },
    ],
  };
}

const round = (n: number) => Math.round(n * 1000) / 1000;
