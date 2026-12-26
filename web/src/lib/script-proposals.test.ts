import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Comment, type Script } from "@core/schema";
import { parseScript } from "@core/script";
import { canAcceptInState, indexProposals, isAccepted, isCurrentProposal, proposalKey, wordDiff } from "./script-proposals";

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../src/core/__fixtures__/script");
const script = (f: string): Script => {
  const r = parseScript(readFileSync(path.join(FIX, f), "utf8"));
  if (!r.ok) throw new Error(r.errors.join("; "));
  return r.script;
};
const v1 = script("proposal-v1.script.json");
const v2 = script("proposal-v2.script.json");
const accepted = Comment.parse(JSON.parse(readFileSync(path.join(FIX, "comment-proposal-v1-accepted.json"), "utf8")));
const withProposal = (over: Partial<Comment["agent"]["proposal"] & object>, human: Partial<Comment["human"]> = {}): Comment => ({
  ...accepted,
  human: { ...accepted.human, acceptedProposal: null, ...human },
  agent: { ...accepted.agent, proposal: { ...accepted.agent.proposal!, ...over } },
});

describe("wordDiff", () => {
  it("strikes removed words and marks added ones, keeping the common text", () => {
    expect(wordDiff("Every review round costs you a day.", "Every extra review round burns a full day.")).toEqual([
      { type: "same", text: "Every " },
      { type: "ins", text: "extra " },
      { type: "same", text: "review round " },
      { type: "del", text: "costs you " },
      { type: "ins", text: "burns " },
      { type: "same", text: "a " },
      { type: "ins", text: "full " },
      { type: "same", text: "day." },
    ]);
  });
  it("additions, removals and huge texts", () => {
    expect(wordDiff("", "New line.")).toEqual([{ type: "ins", text: "New line." }]);
    expect(wordDiff("Old line.", "")).toEqual([{ type: "del", text: "Old line." }]);
    const big = Array.from({ length: 1000 }, (_, i) => `w${i}`).join(" ");
    const out = wordDiff(big, `${big} x`);
    expect(out.map((p) => p.type)).toEqual(["del", "ins"]); // degraded, still correct text
    expect(out[0].text + "").toBe(big);
  });
});

describe("which proposals are shown, and where", () => {
  it("current = same script version and before still found; deleted comments and other versions are left out", () => {
    const c = withProposal({});
    expect(isCurrentProposal(c.agent.proposal!, v1)).toBe(true);
    expect(isCurrentProposal(c.agent.proposal!, v2)).toBe(false); // the accepted proposal is outdated in v2
    expect(isCurrentProposal(c.agent.proposal!, null)).toBe(false); // auto-script / none
    const idx = indexProposals([c, { ...withProposal({}), id: "c-0002", human: { ...c.human, status: "deleted" } }], v1);
    expect([...idx.keys()]).toEqual(["text:s-hook:text"]);
    expect(idx.get("text:s-hook:text")!.map((x) => x.id)).toEqual(["c-0001"]);
    expect(indexProposals([c], v2).size).toBe(0);
    expect(proposalKey({ ...c.agent.proposal!, target: { kind: "guideline", id: "g-palette" } })).toBe("guideline:g-palette");
  });
  it("accepted only at the current revision; accept only before the next version is delivered", () => {
    expect(isAccepted(accepted)).toBe(true);
    expect(isAccepted(withProposal({ revision: 2 }, { acceptedProposal: { revision: 1, at: "x" } }))).toBe(false);
    expect(["reviewing", "submitted", "processing", "delivered", "closed"].map((s) => canAcceptInState(s as never))).toEqual([true, true, true, false, false]);
  });
});
