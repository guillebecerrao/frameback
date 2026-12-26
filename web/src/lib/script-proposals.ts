/**
 * Script change proposals (BL-041, PROTOCOL §8.7), prepared for the script pane and the comment cards: which
 * proposals can be shown in place, where, whether they can still be accepted, and a compact word diff of
 * before → after. Pure and DOM-free (script-proposals.test.ts). Everything here is plain text: callers render the
 * strings as React text nodes, never as HTML.
 */
import { locateProposal } from "@core/script";
import type { Comment, ReviewState, Script, ScriptProposal } from "@core/schema";

/** Review states in which the reviewer may accept a proposal (mirrors the store: before the next version exists). */
const ACCEPT_STATES: readonly ReviewState[] = ["reviewing", "submitted", "processing"];
export const canAcceptInState = (state: ReviewState) => ACCEPT_STATES.includes(state);

/** The proposal was accepted at its current revision. */
export const isAccepted = (c: Comment) => c.agent.proposal != null && c.human.acceptedProposal?.revision === c.agent.proposal.revision;

/**
 * Is the proposal about the script under review? It must target this script's version (a carried comment keeps the
 * proposal it had on the previous version: that one is outdated) and its `before` must still be found in it.
 * `script` null = no producer script (auto-script or none): nothing is current.
 */
export function isCurrentProposal(p: ScriptProposal, script: Script | null): boolean {
  if (!script) return false;
  if (p.target.scriptVersion != null && p.target.scriptVersion !== script.version) return false;
  return locateProposal(script, p) != null;
}

/** Where a proposal is shown in the pane: `text:<section>:<field>`, `section:<id>` or `<kind>:<id>`. */
export function proposalKey(p: ScriptProposal): string {
  const t = p.target;
  return t.kind === "text" ? `text:${t.id}:${t.field ?? ""}` : `${t.kind}:${t.id}`;
}

/** Comments with a current proposal, by placement key (deleted comments and outdated proposals are left out). */
export function indexProposals(comments: readonly Comment[], script: Script | null): Map<string, Comment[]> {
  const out = new Map<string, Comment[]>();
  if (!script) return out;
  for (const c of comments) {
    const p = c.agent.proposal;
    if (!p || c.human.status === "deleted" || !isCurrentProposal(p, script)) continue;
    const k = proposalKey(p);
    const l = out.get(k);
    if (l) l.push(c); else out.set(k, [c]);
  }
  return out;
}

export interface DiffPart { type: "same" | "del" | "ins"; text: string }

/** Above this many token pairs the diff degrades to "all of before struck, all of after inserted". */
const MAX_DIFF_CELLS = 250_000;

/**
 * Word-level diff of before → after (whitespace kept with the words): parts in reading order, adjacent parts of the
 * same type merged. LCS over tokens; long texts fall back to a whole replacement.
 */
export function wordDiff(before: string, after: string): DiffPart[] {
  const a = tokens(before), b = tokens(after);
  const parts: DiffPart[] = [];
  const push = (type: DiffPart["type"], text: string) => {
    if (!text) return;
    const last = parts[parts.length - 1];
    if (last && last.type === type) last.text += text; else parts.push({ type, text });
  };
  if (a.length * b.length > MAX_DIFF_CELLS) {
    push("del", before);
    push("ins", after);
    return parts;
  }
  // lcs[i][j] = LCS length of a[i..] and b[j..]
  const n = a.length, m = b.length;
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { push("same", a[i]); i++; j++; }
    else if (lcs[i + 1][j] >= lcs[i][j + 1]) push("del", a[i++]);
    else push("ins", b[j++]);
  }
  while (i < n) push("del", a[i++]);
  while (j < m) push("ins", b[j++]);
  return parts;
}

/** Words with their trailing whitespace ("Every ", "review ", "round."). */
function tokens(s: string): string[] {
  return s.match(/\S+\s*|\s+/g) ?? [];
}
