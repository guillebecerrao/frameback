/** BL-041: proposals rendered in place (script pane) and on the card — server-rendered markup, no DOM needed. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Comment, type Script } from "@core/schema";
import { parseScript } from "@core/script";
import { TimeStore } from "../hooks/useVideo";
import { ProposalView } from "./ProposalView";
import { ScriptPane } from "./ScriptPane";

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../src/core/__fixtures__/script");
const script = (f: string): Script => {
  const r = parseScript(readFileSync(path.join(FIX, f), "utf8"));
  if (!r.ok) throw new Error(r.errors.join("; "));
  return r.script;
};
const v1 = script("proposal-v1.script.json");
const v2 = script("proposal-v2.script.json");
const base = Comment.parse(JSON.parse(readFileSync(path.join(FIX, "comment-proposal-v1-accepted.json"), "utf8")));
const pending: Comment = { ...base, human: { ...base.human, acceptedProposal: null } };
const xss: Comment = { ...pending, agent: { ...pending.agent, proposal: { ...pending.agent.proposal!, after: '<img src=x onerror="alert(1)"> burns a day' } } };

const video = { time: new TimeStore(), playing: false } as never;
const pane = (props: Record<string, unknown>) => renderToStaticMarkup(createElement(ScriptPane, {
  script: v1, status: "unverified", timeline: null, fps: 30, video, onSeek: () => {}, surface: "column",
  comments: [pending], onComment: () => {}, onFocusComment: () => {}, onAcceptProposal: () => {}, canAcceptProposals: true, ...props,
}));

describe("ProposalView", () => {
  it("escapes the proposal text (plain text, never HTML)", () => {
    const html = renderToStaticMarkup(createElement(ProposalView, { comment: xss, where: "card", canAccept: true, onAccept: () => {} }));
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
    expect(html).toContain('class="sp-prop-del"');
    expect(html).toContain("Accept");
  });
  it("accepted: no Accept button, an Accepted note; outdated: no Accept either", () => {
    const acc = renderToStaticMarkup(createElement(ProposalView, { comment: base, where: "card", canAccept: true, onAccept: () => {} }));
    expect(acc).toContain("data-accepted");
    expect(acc).not.toContain('sp-prop-accept"');
    const old = renderToStaticMarkup(createElement(ProposalView, { comment: pending, where: "card", canAccept: false, outdated: true }));
    expect(old).not.toContain('sp-prop-accept"');
    expect(old).toContain("another script version");
  });
});

describe("ScriptPane shows proposals in place", () => {
  it("under the targeted field, with Accept, without changing the frozen text", () => {
    const html = pane({});
    expect(html).toContain('data-proposals-for="text:s-hook:text"');
    expect(html).toContain('data-proposal="c-0001"');
    expect(html).toContain('sp-prop-accept"');
    expect(html.replace(/<[^>]+>/g, "")).toContain("Every review round costs you a day."); // the frozen script is shown unchanged
  });
  it("readOnly (an older version shown) never shows proposals or Accept", () => {
    const html = pane({ readOnly: true });
    expect(html).not.toContain("data-proposal=");
    expect(html).not.toContain('sp-prop-accept"');
  });
  it("no Accept once the next version is delivered (still shown)", () => {
    const html = pane({ canAcceptProposals: false });
    expect(html).toContain('data-proposal="c-0001"');
    expect(html).not.toContain('sp-prop-accept"');
  });
  it("v2 (fixture): the accepted proposal is shown as a decision with its origin, and the old proposal is not shown in place", () => {
    const html = pane({ script: v2, comments: [base] });
    expect(html).toContain('data-origin-comment="c-0001"');
    expect(html).toContain("from c-0001 · final_v1");
    expect(html).toContain("Every extra review round burns a full day.");
    expect(html).not.toContain("data-proposal=");
  });
});
