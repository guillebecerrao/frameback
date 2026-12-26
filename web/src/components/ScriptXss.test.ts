/**
 * BL-040 (EP-002 S9): every script string, quote, label and proposal the UI renders is plain text. Server-rendered
 * markup of the script pane and the comment panel fed with hostile strings must contain no element, attribute or URL
 * that came from those strings. (The browser check that nothing executes lives in the release Playwright run.)
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Comment, Script } from "@core/schema";
import { parseScript } from "@core/script";
import { TimeStore } from "../hooks/useVideo";
import { CommentsPanel } from "./CommentsPanel";
import { ScriptPane } from "./ScriptPane";

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../src/core/__fixtures__/script");
const parsed = parseScript(readFileSync(path.join(FIX, "xss.script.json"), "utf8"));
if (!parsed.ok) throw new Error(parsed.errors.join("; "));
const fixture: Script = parsed.script;
const PAYLOADS = [
  "<script>alert(1)</script>",
  "<img src=x onerror=alert(1)>",
  "\"><svg onload=alert(1)>",
  "<iframe src=\"https://example.invalid\"></iframe>",
  "javascript:alert(1)",
  "[link](javascript:alert(1))",
];
const HOSTILE = PAYLOADS.join(" ");
const SAFE = "plain words only";

/** The fixture with every string field also carrying `P`, and comments whose every text carries it too. */
function build(P: string, hostileFixture: boolean): { script: Script; comments: Comment[] } {
  const base = hostileFixture ? fixture : sanitize(fixture);
  const script: Script = {
    ...base,
    summary: P,
    sections: base.sections.map((s) => ({ ...s, purpose: `${s.purpose} ${P}`, text: `${s.text} ${P}` })),
    guidelines: base.guidelines.map((g) => ({ ...g, text: `${g.text} ${P}` })),
    decisions: [{ id: "d-x", section: "s-x", text: P, status: "active", origin: { review: hostileFixture ? "<b>v1</b>" : "v1", comment: "c-0001" }, since: 1, supersedes: null }],
    animations: base.animations.map((a) => ({ ...a, text: P })),
    directions: [{ id: "r-x", section: "s-x", kind: "editing", text: P }],
  };

  const q = (hostile: string) => (hostileFixture ? hostile : SAFE);
  const comment = (id: string, over: Partial<Comment>): Comment => ({
    schemaVersion: 1, id, createdAt: iso, updatedAt: iso,
    anchor: { time: { start: 1, end: 2 } }, category: "other", action: null, priority: "should", body: P, snapshot: null,
    human: { status: "open", revision: 1, acceptedProposal: null },
    agent: { status: "prepared", plan: P, reply: P, appliedIn: null, seenRevision: 1, updatedAt: iso },
    thread: [{ author: "agent", at: iso, text: P }, { author: "human", at: iso, text: P }],
    carriedFrom: null,
    ...over,
  });
  const comments: Comment[] = [
    comment("c-0001", { anchor: { time: { start: 0, end: 40 }, target: { kind: "text", id: "s-x", field: "text", quote: q("<iframe src=\"https://example.invalid\"></iframe>"), label: q("<img src=x onerror=alert(1)>"), scriptVersion: 2 } } }),
    comment("c-0002", {
      anchor: { target: { kind: "guideline", id: "g-x", label: q("\"><svg onload=alert(1)>"), scriptVersion: 2 } },
      agent: {
        status: "prepared", plan: null, reply: null, appliedIn: null, seenRevision: 1, updatedAt: iso,
        proposal: { revision: 1, target: { kind: "guideline", id: "g-x", label: q("<script>alert(1)</script>"), scriptVersion: 2 }, before: P, after: `${P} new`, at: iso },
      },
    }),
    comment("c-0003", { anchor: { target: { kind: "decision", id: "d-x", missing: true, label: q("javascript:alert(1)") } } }),
  ];
  return { script, comments };
}

/** The xss fixture with its strings replaced by plain words (same structure): the markup baseline. */
function sanitize(sc: Script): Script {
  return {
    ...sc, title: SAFE,
    sections: sc.sections.map((x) => ({ ...x, title: SAFE, purpose: SAFE, text: SAFE })),
    guidelines: sc.guidelines.map((g) => ({ ...g, text: SAFE })),
    animations: sc.animations.map((a) => ({ ...a, label: SAFE, text: SAFE })),
  };
}

const iso = "2026-11-22T10:00:00.000Z";

const video = { time: new TimeStore(), playing: false } as never;
const noop = () => {};
const pane = ({ script, comments }: ReturnType<typeof build>, P: string) => renderToStaticMarkup(createElement(ScriptPane, {
  script, status: "stale", warnings: [P], timeline: null, fps: 24, video, onSeek: noop, surface: "column",
  comments, onComment: noop, onFocusComment: noop, onAcceptProposal: noop, canAcceptProposals: true,
}));
const panel = ({ script, comments }: ReturnType<typeof build>) => renderToStaticMarkup(createElement(CommentsPanel, {
  rid: "final_v2", comments, fps: 24, state: "reviewing", focusId: null, composer: null, hideResolvedOnTimeline: false,
  onHideResolvedOnTimeline: noop, draftId: null, onFocus: noop, onPatch: async () => {}, onDelete: async () => {},
  onStatus: async () => {}, onReply: async () => {}, script, onAcceptProposal: async () => {},
}));

/** Every element and attribute name in the markup (attribute VALUES are blanked first: React quotes and escapes them). */
function shape(html: string): string[] {
  const tags = html.replace(/="[^"]*"/g, '=""');
  const out: string[] = [];
  for (const m of tags.matchAll(/<([a-zA-Z][\w-]*)([^>]*)>/g)) {
    out.push(m[1].toLowerCase());
    for (const a of m[2].matchAll(/\s([^\s=/>]+)/g)) out.push(`${m[1].toLowerCase()}@${a[1].toLowerCase()}`);
  }
  return out.sort();
}
/** What the hostile strings added to the markup compared with plain words in the same places (should be nothing). */
function injected(hostile: string, safe: string): string[] {
  const base = new Map<string, number>();
  for (const k of shape(safe)) base.set(k, (base.get(k) ?? 0) + 1);
  const extra: string[] = [];
  for (const k of shape(hostile)) {
    const left = base.get(k) ?? 0;
    if (left > 0) base.set(k, left - 1);
    else extra.push(k);
  }
  for (const m of hostile.matchAll(/\s(?:href|src|action|formaction)="\s*javascript:/gi)) extra.push(`url ${m[0]}`);
  return extra;
}

describe("XSS: hostile script strings, quotes, labels and proposals render as text", () => {
  const hostile = build(HOSTILE, true), safe = build(SAFE, false);

  it("script pane (sections, guidelines, decisions, animations, directions, warnings, badges, proposals in place)", () => {
    const html = pane(hostile, HOSTILE);
    expect(injected(html, pane(safe, SAFE))).toEqual([]);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("&quot;&gt;&lt;svg onload=alert(1)&gt;");
    expect(html).toContain("[link](javascript:alert(1))"); // Markdown is not interpreted either
    expect(html).toContain('data-proposal="c-0002"'); // the proposal is there, escaped
  });

  it("comment panel (body, target chip, plan, reply, thread, proposal card)", () => {
    const html = panel(hostile);
    expect(injected(html, panel(safe))).toEqual([]);
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("sp-prop"); // the proposal card is rendered
  });

  it("the detector itself catches real markup", () => {
    expect(injected('<p>x</p><img src="x" onerror="a()"><a href="javascript:x">y</a>', "<p>x</p>")).toEqual(
      expect.arrayContaining(["img", "img@onerror", "a", 'url  href="javascript:']),
    );
  });
});
