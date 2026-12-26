import { describe, expect, it } from "vitest";
import type { ReviewPresence } from "@core/api";
import { presenceView } from "./presence";

const base = (over: Partial<ReviewPresence> = {}): ReviewPresence => ({
  status: "none", listeners: [], readSeq: null, lastSeq: 3, lastHuman: { seq: 3, at: "2026-11-22T10:00:00Z", type: "comment.created" },
  unread: { count: 0, includesSubmit: false, oldestAt: null }, attention: null, at: "2026-11-22T10:10:00Z", ...over,
});

describe("presenceView (BL-077)", () => {
  it("agent listening and caught up", () => {
    expect(presenceView(base({ status: "listening", readSeq: 3 }))).toMatchObject({ tone: "ok", long: "Agent listening · read up to your last comment" });
    expect(presenceView(base({ status: "listening", readSeq: 4, lastHuman: { seq: 4, at: "x", type: "review.submitted" } })).long).toBe("Agent listening · read up to your submit");
    expect(presenceView(base({ status: "listening", readSeq: 0, lastHuman: null })).long).toBe("Agent listening");
  });
  it("no agent listening", () => {
    expect(presenceView(base({ lastHuman: null }))).toMatchObject({ tone: "idle", short: "No agent", long: "No agent listening" });
    expect(presenceView(base({ readSeq: 3 })).long).toBe("No agent listening · the last one read up to your last comment");
  });
  it("warns when the submit or comments were not read", () => {
    expect(presenceView(base({ attention: "unread_submit", unread: { count: 2, includesSubmit: true, oldestAt: "x" } }))).toMatchObject({
      tone: "warn", long: "Agent hasn't read your submit · no agent listening",
    });
    expect(presenceView(base({ attention: "unread_comments", unread: { count: 1, includesSubmit: false, oldestAt: "x" } })).long).toBe("Agent hasn't read your last comment · no agent listening");
    expect(presenceView(base({ status: "listening", attention: "unread_comments", unread: { count: 3, includesSubmit: false, oldestAt: "x" } })).long).toBe("Agent listening but hasn't read your last 3 comments");
    expect(presenceView(base({ attention: "submit_not_acted" }))).toMatchObject({ tone: "warn", short: "Stalled" });
  });
  it("old watcher: cannot tell if it still runs", () => {
    expect(presenceView(base({ status: "unknown", readSeq: 3 }))).toMatchObject({ tone: "idle", long: "Agent read up to your last comment" });
  });
});
