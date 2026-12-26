/** BL-158: a message of the agent is closed from its card, whatever the state of the review. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Comment, REVIEW_STATES, type ReviewState } from "@core/schema";
import { CommentsPanel } from "./CommentsPanel";

const at = "2026-12-01T10:00:00.000Z";
const message = (asks: boolean): Comment => Comment.parse({
  schemaVersion: 1, id: "c-0001", createdAt: at, updatedAt: at, anchor: { scope: "video" }, category: "other", priority: "should", body: "Three covers", openedBy: "agent",
  human: { status: "open", revision: 1 }, agent: { status: "applied" }, thread: [{ author: "agent", at, text: "Three covers", asks }],
});
const panel = (c: Comment, state: ReviewState) => {
  const nothing = async () => {};
  return renderToStaticMarkup(createElement(CommentsPanel, { rid: "r", comments: [c], fps: 30, state, focusId: null, composer: null, hideResolvedOnTimeline: false, onHideResolvedOnTimeline: () => {}, draftId: null, onFocus: () => {}, onPatch: nothing, onDelete: nothing, onStatus: nothing, onReply: nothing }));
};

describe("the card of a message the agent opened", () => {
  it("offers Close in every state, and nothing to edit nor delete", () => {
    for (const state of REVIEW_STATES) {
      const html = panel(message(false), state);
      expect(html, state).toContain("data-close-message");
      expect(html, state).not.toContain("Delete comment");
    }
    expect(panel(message(true), "submitted")).toContain("Close without answering");
  });
  it("a comment of the owner does not get it", () => {
    expect(panel({ ...message(false), openedBy: undefined }, "reviewing")).not.toContain("data-close-message");
  });
});
