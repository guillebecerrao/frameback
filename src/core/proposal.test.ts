/** Script change proposals (BL-041, PROTOCOL §8.7): validation, store writes, acceptance, events. */
import { readFileSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { Comment, SCRIPT_LIMITS, Script, type ProposalInput } from "./schema.js";
import { locateProposal, parseScript, resolveProposal } from "./script.js";
import * as S from "./store.js";
import { renderComment } from "./export.js";
import { truncateTargetQuote, WEBHOOK_QUOTE_MAX } from "./webhook.js";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__", "script");
const read = (f: string) => readFileSync(path.join(dir, f), "utf8");
const parsed = (f: string): Script => {
  const r = parseScript(read(f));
  if (!r.ok) throw new Error(r.errors.join("; "));
  return r.script;
};
const v1 = parsed("proposal-v1.script.json");
const HOOK = "Every review round costs you a day.";

describe("resolveProposal (validation against the frozen script)", () => {
  const ok = (input: ProposalInput) => {
    const r = resolveProposal(v1, input);
    if (!r.ok) throw new Error(r.error);
    return r.target;
  };
  const err = (input: ProposalInput) => {
    const r = resolveProposal(v1, input);
    if (r.ok) throw new Error("expected an error");
    return r.error;
  };

  it("completes a loose text target: quote, offsets, label, scriptVersion", () => {
    const t = ok({ target: { kind: "text", id: "s-hook", field: "text" }, before: "costs you a day", after: "burns a full day" });
    expect(t).toEqual({ kind: "text", id: "s-hook", field: "text", quote: "costs you a day", offsets: { start: 19, end: 34 }, label: "Hook", scriptVersion: 1 });
  });

  it("accepts section, animation (label), guideline, decision and direction targets", () => {
    expect(ok({ target: { kind: "section", id: "s-cta" }, before: "Call to action", after: "Try it" }).label).toBe("Call to action");
    expect(ok({ target: { kind: "animation", id: "a-lt-1" }, before: "Name + role", after: "Name only" }).label).toBe("Name + role");
    expect(ok({ target: { kind: "guideline", id: "g-palette" }, before: "Two accent colors max", after: "One accent color" }).kind).toBe("guideline");
    expect(ok({ target: { kind: "decision", id: "d-001" }, before: "no title card", after: "a short title card" }).kind).toBe("decision");
    expect(ok({ target: { kind: "direction", id: "r-1" }, before: "Medium shot", after: "Close-up" }).kind).toBe("direction");
  });

  it("an empty before is an addition (placed at the end of the field)", () => {
    const t = ok({ target: { kind: "text", id: "s-hook", field: "text" }, before: "", after: " Every single time." });
    expect(t.quote).toBe(HOOK);
    expect(locateProposal(v1, { target: t, before: "" })).toEqual({ field: "text", start: HOOK.length, end: HOOK.length });
  });

  it("REJECTS a before that does not match the frozen text (not a warning)", () => {
    expect(err({ target: { kind: "text", id: "s-hook", field: "text" }, before: "Every review costs a day.", after: "x" })).toMatch(/before does not match the frozen script/);
    // a field other than the targeted one does not count
    expect(err({ target: { kind: "text", id: "s-hook", field: "purpose" }, before: HOOK, after: "x" })).toMatch(/does not match/);
  });

  it("rejects unknown targets, transcript targets, a missing field and after == before", () => {
    expect(err({ target: { kind: "section", id: "s-nope" }, before: "", after: "x" })).toMatch(/does not exist in script version 1/);
    expect(err({ target: { kind: "transcript", id: "s-hook" }, before: "", after: "x" })).toMatch(/cannot target the transcript/);
    expect(err({ target: { kind: "text", id: "s-hook" }, before: "", after: "x" })).toMatch(/requires field/);
    expect(err({ target: { kind: "section", id: "s-hook", field: "text" }, before: "", after: "x" })).toMatch(/only allowed for kind=text/);
    expect(err({ target: { kind: "text", id: "s-hook", field: "text" }, before: HOOK, after: HOOK })).toMatch(/same as before/);
  });

  it("the size limit and plain text are enforced by the schema", async () => {
    const { ProposalInput } = await import("./schema.js");
    const big = "x".repeat(SCRIPT_LIMITS.proposalText + 1);
    expect(ProposalInput.safeParse({ target: { kind: "section", id: "s-hook" }, before: "", after: big }).success).toBe(false);
    expect(ProposalInput.safeParse({ target: { kind: "section", id: "s-hook" }, before: "", after: "a\u0007b" }).success).toBe(false);
    // HTML is just text: accepted and stored as is (the UI escapes it)
    expect(ProposalInput.safeParse({ target: { kind: "section", id: "s-hook" }, before: "", after: "<img src=x onerror=alert(1)>" }).success).toBe(true);
  });
});

// ----------------------------------------------------------------- store ----

let tmp: string;
let video: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-prop-"));
  video = path.join(tmp, "final_v1.mp4");
  await fs.writeFile(video, "x");
});

async function reviewWithScript(script: Script | null = v1) {
  const { dir: rd } = await S.openReview(video, script ? { script: { script, status: "unverified" } } : {});
  const c = await S.createComment(rd, {
    anchor: { time: { start: 0, end: 6.4 }, target: { kind: "text", id: "s-hook", field: "text", quote: "costs you a day", scriptVersion: 1 } },
    category: "other",
    body: "Make the hook sharper.",
  });
  return { rd, c };
}
const hookProposal = (after = "Every extra review round burns a full day."): ProposalInput => ({
  target: { kind: "text", id: "s-hook", field: "text" }, before: HOOK, after,
});

describe("store: writing a proposal (agent)", () => {
  it("stores it with revision 1, emits comment.agent_status with the proposal, never touches the frozen script", async () => {
    const { rd, c } = await reviewWithScript();
    const frozenBefore = await fs.readFile(path.join(rd, S.SCRIPT_FILE), "utf8");
    const next = await S.updateCommentAgent(rd, c.id, { status: "prepared", proposal: hookProposal() });
    expect(next.agent.proposal).toMatchObject({ revision: 1, before: HOOK, after: "Every extra review round burns a full day.", target: { scriptVersion: 1, offsets: { start: 0, end: 35 } } });
    expect(Comment.parse(JSON.parse(await fs.readFile(path.join(rd, "comments", `${c.id}.json`), "utf8"))).agent.proposal?.revision).toBe(1);
    const ev = (await S.readEvents(rd)).at(-1)!;
    expect(ev).toMatchObject({ type: "comment.agent_status", actor: "agent", commentId: c.id, data: { status: "prepared", proposalChanged: true, proposal: { revision: 1 } } });
    expect(await fs.readFile(path.join(rd, S.SCRIPT_FILE), "utf8")).toBe(frozenBefore);
  });

  it("same proposal again keeps the revision; a different one bumps it; null removes it", async () => {
    const { rd, c } = await reviewWithScript();
    await S.updateCommentAgent(rd, c.id, { proposal: hookProposal() });
    const same = await S.updateCommentAgent(rd, c.id, { proposal: hookProposal(), plan: "p" });
    expect(same.agent.proposal?.revision).toBe(1);
    expect((await S.readEvents(rd)).at(-1)!.data).not.toHaveProperty("proposalChanged");
    const other = await S.updateCommentAgent(rd, c.id, { proposal: hookProposal("A bad round costs a day.") });
    expect(other.agent.proposal?.revision).toBe(2);
    const cleared = await S.updateCommentAgent(rd, c.id, { proposal: null });
    expect(cleared.agent.proposal).toBeNull();
    expect((await S.readEvents(rd)).at(-1)!.data).toMatchObject({ proposal: null, proposalChanged: true });
  });

  it("is rejected without a producer script, with a bad before, or on a deleted comment", async () => {
    const { rd, c } = await reviewWithScript();
    await expect(S.updateCommentAgent(rd, c.id, { proposal: { ...hookProposal(), before: "nope" } })).rejects.toThrow(/invalid proposal: before does not match/);
    expect((await S.readComment(rd, c.id)).agent.proposal ?? null).toBeNull();
    await S.setHumanStatus(rd, c.id, "deleted");
    await expect(S.updateCommentAgent(rd, c.id, { proposal: hookProposal() })).rejects.toThrow(/deleted/);

    video = path.join(tmp, "other_v1.mp4");
    await fs.writeFile(video, "x");
    const { dir: noScript } = await S.openReview(video);
    const c2 = await S.createComment(noScript, { anchor: { time: { start: 1 } }, category: "cut", body: "b" });
    await expect(S.updateCommentAgent(noScript, c2.id, { proposal: hookProposal() })).rejects.toThrow(/no frozen script/);
  });
});

describe("store: accepting a proposal (reviewer)", () => {
  it("records human.acceptedProposal and emits comment.proposal_accepted (actor human) for watch", async () => {
    const { rd, c } = await reviewWithScript();
    await S.updateCommentAgent(rd, c.id, { proposal: hookProposal() });
    const acc = await S.acceptProposal(rd, c.id, 1);
    expect(acc.human.acceptedProposal).toMatchObject({ revision: 1, at: expect.any(String) });
    expect(acc.human.revision).toBe(1); // content unchanged: the agent's work is not made stale
    const ev = (await S.readEvents(rd)).at(-1)!;
    expect(ev).toMatchObject({
      type: "comment.proposal_accepted", actor: "human", commentId: c.id,
      data: { revision: 1, before: HOOK, after: "Every extra review round burns a full day.", target: { kind: "text", id: "s-hook" }, body: "Make the hook sharper." },
    });
    // idempotent: no second event
    const n = (await S.readEvents(rd)).length;
    await S.acceptProposal(rd, c.id, 1);
    expect((await S.readEvents(rd)).length).toBe(n);
    // the export tells the agent to record it in the next version
    expect((await renderComment(rd, acc)).join("\n")).toMatch(/Proposal \(rev 1, ACCEPTED: record it as a decision in the next version\)/);
  });

  it("refuses a stale revision, a comment without proposal, and a review past delivery", async () => {
    const { rd, c } = await reviewWithScript();
    await expect(S.acceptProposal(rd, c.id, 1)).rejects.toThrow(/has no proposal/);
    await S.updateCommentAgent(rd, c.id, { proposal: hookProposal() });
    await S.updateCommentAgent(rd, c.id, { proposal: hookProposal("Rewritten.") });
    await expect(S.acceptProposal(rd, c.id, 1)).rejects.toMatchObject({ code: "conflict" });
    // allowed after submit (the agent may still be processing)
    await S.submitReview(rd);
    expect((await S.acceptProposal(rd, c.id, 2)).human.acceptedProposal?.revision).toBe(2);
    await S.setReviewState(rd, "processing");
    await S.updateCommentAgent(rd, c.id, { proposal: hookProposal("Third.") });
    expect((await S.readComment(rd, c.id)).agent.proposal?.revision).toBe(3);
    const next = path.join(tmp, "final_v2.mp4");
    await fs.writeFile(next, "y");
    await S.setReviewState(rd, "delivered", { nextVideo: next });
    await expect(S.acceptProposal(rd, c.id, 3)).rejects.toThrow(/already delivered/);
  });

  it("a rewrite after an acceptance gets a revision above the accepted one (the acceptance no longer matches)", async () => {
    const { rd, c } = await reviewWithScript();
    await S.updateCommentAgent(rd, c.id, { proposal: hookProposal() });
    await S.acceptProposal(rd, c.id, 1);
    await S.updateCommentAgent(rd, c.id, { proposal: null });
    const again = await S.updateCommentAgent(rd, c.id, { proposal: hookProposal("New text.") });
    expect(again.agent.proposal?.revision).toBe(2);
    expect(again.human.acceptedProposal?.revision).toBe(1);
  });
});

describe("v1 → v2 fixture: the accepted proposal is a decision with origin in the next script", () => {
  it("the v1 comment's accepted proposal matches v1 and becomes d-002 (origin) in v2, whose text carries the change", () => {
    const c = Comment.parse(JSON.parse(read("comment-proposal-v1-accepted.json")));
    const p = c.agent.proposal!;
    expect(c.human.acceptedProposal?.revision).toBe(p.revision);
    expect(resolveProposal(v1, p).ok).toBe(true);
    const v2 = parsed("proposal-v2.script.json");
    expect(v2.version).toBe(2);
    const d = v2.decisions.find((x) => x.origin?.comment === c.id)!;
    expect(d).toMatchObject({ id: "d-002", status: "active", since: 2, origin: { review: "final_v1", comment: "c-0001" } });
    expect(v2.sections.find((s) => s.id === "s-hook")!.text).toBe(p.after);
    // the old proposal does not match v2 any more (it is outdated there)
    expect(locateProposal(v2, p)).toBeNull();
  });
});

describe("webhook payloads", () => {
  it("truncate a proposal's before/after like target.quote", () => {
    const long = "y".repeat(1000);
    const out = truncateTargetQuote({ before: long, after: "short", target: { quote: long } });
    expect(Array.from(out.before as string).length).toBe(WEBHOOK_QUOTE_MAX);
    expect(out.after).toBe("short");
    expect(Array.from((out.target as { quote: string }).quote).length).toBe(WEBHOOK_QUOTE_MAX);
  });
});
