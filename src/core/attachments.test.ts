/**
 * BL-089 — files in agent replies: write-time validation, `--general` messages, human replies about an attachment,
 * serve-time re-validation and the attack cases (outside the root, hidden files, review internals, symlink escape).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  addThreadMessage,
  agentReply,
  attachmentFile,
  attachmentRoot,
  carryComments,
  createComment,
  isUnansweredQuestion,
  openReview,
  p,
  readComment,
  readEvents,
  resolveAttachments,
  updateCommentHuman,
} from "./index.js";

let tmp: string;
let edit: string;
let video: string;
let dir: string;

const PNG = Buffer.from("89504e470d0a1a0a", "hex");

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-att-")));
  edit = path.join(tmp, "proj", "edit");
  await fs.mkdir(path.join(edit, "variaciones"), { recursive: true });
  video = path.join(edit, "clip_v1.mp4");
  await fs.writeFile(video, Buffer.alloc(2048, 1));
  for (const f of ["variaciones/a.png", "variaciones/b.png", "notes.md", "draft.mp4", "brief.pdf"]) await fs.writeFile(path.join(edit, f), PNG);
  await fs.writeFile(path.join(tmp, "outside.png"), PNG);
  ({ dir } = await openReview(video));
});
afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

const human = () => createComment(dir, { anchor: { time: { start: 1 } }, category: "element", body: "Try two variations of the lower third" });

describe("attachment root", () => {
  it("is the video's folder for a loose video, the project folder when there is a manifest", async () => {
    expect(await attachmentRoot(dir)).toBe(edit);
    await fs.writeFile(path.join(tmp, "proj", "proyecto.json"), JSON.stringify({ kind: "frameback.project", schemaVersion: 1, name: "Proj", template: "v1" }));
    expect(await attachmentRoot(dir)).toBe(path.join(tmp, "proj"));
  });
});

describe("write time (CLI / MCP go through resolveAttachments)", () => {
  it("accepts project-relative, cwd-relative and absolute paths inside the root; infers the kind; keeps labels", async () => {
    const c = await human();
    const out = await agentReply(dir, {
      commentId: c.id,
      text: "Two options",
      attachments: [
        { path: "variaciones/a.png", label: "A · warm" },
        { path: "b.png", label: "B · contrast" }, // relative to cwd below
        { path: path.join(edit, "notes.md") },
        { path: "draft.mp4" },
        { path: "brief.pdf" },
      ],
      cwd: path.join(edit, "variaciones"),
    });
    const m = out.thread.at(-1)!;
    expect(m.author).toBe("agent");
    expect(m.asks).toBe(false);
    expect(m.attachments).toEqual([
      { path: "variaciones/a.png", label: "A · warm", kind: "image" },
      { path: "variaciones/b.png", label: "B · contrast", kind: "image" },
      { path: "notes.md", kind: "text" },
      { path: "draft.mp4", kind: "video" },
      { path: "brief.pdf", kind: "pdf" },
    ]);
    const ev = (await readEvents(dir)).at(-1)!;
    expect(ev.type).toBe("thread.message");
    expect(ev.actor).toBe("agent");
    expect(ev.data?.attachments).toEqual(m.attachments);
    expect(JSON.stringify(ev)).not.toContain(tmp); // events reach reviewers: never absolute paths
  });

  it("an attached question still counts as Agent asks", async () => {
    const c = await human();
    const out = await agentReply(dir, { commentId: c.id, text: "A or B?", asks: true, attachments: [{ path: "variaciones/a.png" }] });
    expect(isUnansweredQuestion(out)).toBe(true);
  });

  it.each([
    ["absolute outside the root", () => path.join(tmp, "outside.png"), /outside the project folder/],
    ["relative escape", () => "../../outside.png", /outside the project folder/],
    ["missing file", () => "variaciones/nope.png", /not found|outside/],
    ["a directory", () => "variaciones", /regular file/],
    ["a dot-file", () => ".secret.png", /hidden files/],
    ["inside a dot-dir", () => ".cache/x.png", /hidden files/],
    ["review internals", () => "review/clip_v1/review.json", /hidden files/],
    ["a script sidecar", () => "clip_v1.script.json", /hidden files/],
    ["a partial upload", () => "big.mp4.part", /hidden files/],
  ])("refuses %s", async (_name, rel, re) => {
    await fs.mkdir(path.join(edit, ".cache"), { recursive: true });
    for (const f of [".secret.png", ".cache/x.png", "clip_v1.script.json", "big.mp4.part"]) await fs.writeFile(path.join(edit, f), PNG);
    const c = await human();
    await expect(agentReply(dir, { commentId: c.id, text: "x", attachments: [{ path: rel() }], cwd: edit })).rejects.toThrow(re);
    expect((await readComment(dir, c.id)).thread).toHaveLength(0); // nothing written
  });

  it("refuses a symlink inside the project that points outside it", async () => {
    await fs.symlink(path.join(tmp, "outside.png"), path.join(edit, "link.png"));
    const c = await human();
    await expect(agentReply(dir, { commentId: c.id, text: "x", attachments: [{ path: "link.png" }] })).rejects.toThrow(/outside/);
    await expect(agentReply(dir, { commentId: c.id, text: "x", attachments: [{ path: path.join(edit, "link.png") }] })).rejects.toThrow(/outside/);
  });

  it("caps the number of attachments and folds duplicates", async () => {
    const many = Array.from({ length: 13 }, () => ({ path: "notes.md" }));
    await expect(resolveAttachments(dir, many)).rejects.toThrow(/at most 12/);
    expect(await resolveAttachments(dir, [{ path: "notes.md" }, { path: path.join(edit, "notes.md") }])).toHaveLength(1);
  });

  it("only the agent attaches; the human store path refuses attachments", async () => {
    const c = await human();
    await expect(addThreadMessage(dir, c.id, "human", "hi", { attachments: [{ path: "notes.md" }] })).rejects.toThrow(/only the agent/);
  });
});

describe("--general: a message the agent opens itself", () => {
  it("creates a general comment openedBy agent, with the message and files in its thread, in any review state", async () => {
    const c = await agentReply(dir, { general: true, text: "Here are three cover options", attachments: [{ path: "variaciones/a.png" }, { path: "variaciones/b.png" }] });
    expect(c.openedBy).toBe("agent");
    expect(c.anchor).toEqual({ scope: "video" });
    expect(c.body).toBe("Here are three cover options");
    expect(c.agent.status).toBe("applied");
    expect(c.thread).toHaveLength(1);
    expect(c.thread[0].attachments?.map((a) => a.path)).toEqual(["variaciones/a.png", "variaciones/b.png"]);
    const ev = (await readEvents(dir)).at(-1)!;
    expect(ev).toMatchObject({ type: "thread.message", actor: "agent", commentId: c.id, data: { opened: true, scope: "video" } });
    // the human cannot rewrite the agent's words; they answer in the thread
    await expect(updateCommentHuman(dir, c.id, { body: "changed" })).rejects.toThrow(/opened by the agent/);
  });

  it("needs exactly one of comment id / general", async () => {
    await expect(agentReply(dir, { text: "x" })).rejects.toThrow(/general/);
    await expect(agentReply(dir, { general: true, commentId: "c-0001", text: "x" })).rejects.toThrow(/not both/);
  });

  it("is not carried to the next version (a conversation, not feedback to verify)", async () => {
    await human();
    await agentReply(dir, { general: true, text: "options" });
    const v2 = path.join(edit, "clip_v2.mp4");
    await fs.writeFile(v2, Buffer.alloc(2048, 2));
    const { dir: dir2 } = await openReview(v2);
    const carried = await carryComments(dir, dir2);
    expect(carried).toHaveLength(1);
    expect(carried[0].openedBy).toBeUndefined();
  });
});

describe("the human answers about one attachment", () => {
  it("stores about {path, label} copied from the attachment and emits it", async () => {
    const c = await human();
    await agentReply(dir, { commentId: c.id, text: "A or B?", asks: true, attachments: [{ path: "variaciones/a.png", label: "A" }, { path: "variaciones/b.png", label: "B" }] });
    const out = await addThreadMessage(dir, c.id, "human", "I'll keep B, more contrast", { about: { path: "variaciones/b.png" } });
    expect(out.thread.at(-1)).toMatchObject({ author: "human", about: { path: "variaciones/b.png", label: "B" } });
    expect(isUnansweredQuestion(out)).toBe(false);
    const ev = (await readEvents(dir)).at(-1)!;
    expect(ev.data).toMatchObject({ author: "human", about: { path: "variaciones/b.png", label: "B" } });
  });

  it("refuses a reference to a file that is not an attachment of the thread", async () => {
    const c = await human();
    await agentReply(dir, { commentId: c.id, text: "A", attachments: [{ path: "variaciones/a.png" }] });
    await expect(addThreadMessage(dir, c.id, "human", "x", { about: { path: "notes.md" } })).rejects.toThrow(/not an attachment/);
    await expect(addThreadMessage(dir, c.id, "human", "x", { about: { path: "../outside.png" } })).rejects.toThrow();
  });
});

describe("serve time (attachmentFile re-validates the stored path)", () => {
  async function delivered() {
    const c = await human();
    await agentReply(dir, { commentId: c.id, text: "A / B", attachments: [{ path: "variaciones/a.png" }, { path: "variaciones/b.png" }] });
    return c.id;
  }

  it("resolves a valid attachment by position", async () => {
    const id = await delivered();
    const r = await attachmentFile(dir, id, 0, 1);
    expect(r.ok && r.abs).toBe(path.join(edit, "variaciones", "b.png"));
    expect((await attachmentFile(dir, id, 0, 2)).ok).toBe(false);
    expect((await attachmentFile(dir, id, 5, 0)).ok).toBe(false);
    expect((await attachmentFile(dir, "c-0999", 0, 0)).ok).toBe(false);
  });

  it("refuses a file swapped for a symlink that leaves the project after it was attached", async () => {
    const id = await delivered();
    await fs.rm(path.join(edit, "variaciones", "a.png"));
    await fs.symlink(path.join(tmp, "outside.png"), path.join(edit, "variaciones", "a.png"));
    expect(await attachmentFile(dir, id, 0, 0)).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses tampered comment files: hidden paths, review internals, escapes", async () => {
    const id = await delivered();
    const file = p.comment(dir, id);
    const tamper = async (bad: string) => {
      const json = JSON.parse(await fs.readFile(file, "utf8"));
      json.thread[0].attachments[0].path = bad;
      await fs.writeFile(file, JSON.stringify(json));
      return attachmentFile(dir, id, 0, 0);
    };
    await fs.writeFile(path.join(edit, ".env"), "SECRET=1");
    expect((await tamper(".env")).ok).toBe(false);
    expect((await tamper("review/clip_v1/review.json")).ok).toBe(false);
    expect((await tamper("REVIEW/clip_v1/review.json")).ok).toBe(false);
    expect((await tamper("../outside.png")).ok).toBe(false); // the schema refuses it: the comment does not even parse
    expect((await tamper("/etc/hosts")).ok).toBe(false);
  });

  it("serves nothing from a deleted comment or from a human message", async () => {
    const id = await delivered();
    const file = p.comment(dir, id);
    const json = JSON.parse(await fs.readFile(file, "utf8"));
    json.thread.push({ author: "human", at: json.thread[0].at, text: "x", attachments: [{ path: "notes.md" }] });
    await fs.writeFile(file, JSON.stringify(json));
    expect((await attachmentFile(dir, id, 1, 0)).ok).toBe(false);
    json.human.status = "deleted";
    await fs.writeFile(file, JSON.stringify(json));
    expect((await attachmentFile(dir, id, 0, 0)).ok).toBe(false);
  });
});
