import { humanViewNotice } from "./watch.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as S from "../core/store.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const entry = path.join(root, "src", "cli", "index.ts");
/** BL-115: the CLI must report whatever package.json says, never a literal. */
const pkgVersion = (JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version: string }).version;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let tmp: string;
let video: string;
beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-cli-"));
  video = path.join(tmp, "cut_v1.mp4");
  await fs.writeFile(video, "x");
});
afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", entry, ...args], { cwd: root, encoding: "utf8", timeout: 30_000 });

/** Start a long-running CLI process and collect its output. */
function start(...args: string[]) {
  const child = spawn(process.execPath, ["--import", "tsx", entry, ...args], { cwd: root });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
  return {
    child,
    exited,
    out: () => stdout,
    err: () => stderr,
    lines: () => stdout.split("\n").filter(Boolean),
    async waitFor(predicate: () => boolean, ms = 15_000) {
      const deadline = Date.now() + ms;
      while (!predicate() && Date.now() < deadline) await sleep(50);
      if (!predicate()) throw new Error(`timed out; stdout=${stdout} stderr=${stderr}`);
    },
  };
}

const nc = (body: string, start = 1) => ({ anchor: { time: { start } }, category: "cut" as const, body });

describe("frameback --version / errors", () => {
  it("prints the version", () => {
    const r = run("--version");
    expect(r.stdout.trim()).toBe(pkgVersion);
  });

  it("reports a missing review without a stack trace", () => {
    const r = run("list", video);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^frameback: no review found at .*cut_v1/);
    expect(r.stderr).not.toMatch(/\n\s+at /);
  });

  it("rejects an unknown event type", () => {
    const r = run("watch", video, "--exit-on", "nope");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/unknown event type 'nope'/);
  });
});

describe("frameback watch", () => {
  it("replays, tails and exits on review.submitted (--json, one event per line)", async () => {
    const { dir } = await S.openReview(video);
    await S.createComment(dir, nc("first"));
    const w = start("watch", video, "--json", "--exit-on", "review.submitted");
    await w.waitFor(() => w.lines().length >= 2);
    expect(w.lines().map((l) => JSON.parse(l).type)).toEqual(["review.opened", "comment.created"]);

    await S.createComment(dir, nc("second", 2));
    await S.submitReview(dir);
    expect(await w.exited).toBe(0);
    const events = w.lines().map((l) => JSON.parse(l));
    expect(events.map((e) => e.type)).toEqual(["review.opened", "comment.created", "comment.created", "review.submitted"]);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(w.err()).toMatch(/watching .*cut_v1/);
    expect(w.err()).not.toMatch(/human view/); // piped stdout: no notice
  });

  it("waits for a review that does not exist yet", async () => {
    const w = start("watch", video, "--json", "--exit-on", "comment.created");
    await w.waitFor(() => /waiting for review/.test(w.err()));
    const { dir } = await S.openReview(video);
    await S.createComment(dir, nc("hello"));
    expect(await w.exited).toBe(0);
    expect(w.lines().map((l) => JSON.parse(l).type)).toEqual(["review.opened", "comment.created"]);
  });

  it("honours --since and --tail", async () => {
    const { dir } = await S.openReview(video);
    await S.createComment(dir, nc("a"));
    await S.createComment(dir, nc("b", 2));

    const since = start("watch", video, "--json", "--since", "2", "--exit-on", "comment.created");
    expect(await since.exited).toBe(0);
    expect(since.lines().map((l) => JSON.parse(l).seq)).toEqual([3]);

    const tail = start("watch", video, "--json", "--tail", "--exit-on", "thread.message");
    await tail.waitFor(() => /watching/.test(tail.err()));
    await S.addThreadMessage(dir, "c-0001", "agent", "hi");
    expect(await tail.exited).toBe(0);
    expect(tail.lines().map((l) => JSON.parse(l).type)).toEqual(["thread.message"]);
  });

  it("resumes from the saved cursor: events written while stopped arrive exactly once", async () => {
    const { dir } = await S.openReview(video);
    await S.createComment(dir, nc("a"));
    const first = start("watch", video, "--json");
    await first.waitFor(() => first.lines().length >= 2);
    first.child.kill("SIGINT");
    await first.exited;
    expect(first.lines().map((l) => JSON.parse(l).seq)).toEqual([1, 2]);

    await S.createComment(dir, nc("b", 2)); // written while no watcher runs
    await S.createComment(dir, nc("c", 3));
    const second = start("watch", video, "--json");
    await second.waitFor(() => second.lines().length >= 2);
    await sleep(600); // no duplicates trickle in
    expect(second.lines().map((l) => JSON.parse(l).seq)).toEqual([3, 4]);
    expect(second.err()).toMatch(/resumed from cursor 'watch'/);
    second.child.kill("SIGINT");
    await second.exited;
    // BL-077: the cursor file is also the presence heartbeat; a clean stop says so
    expect(JSON.parse(await fs.readFile(path.join(dir, ".cursors", "watch.json"), "utf8"))).toMatchObject({
      seq: 4, kind: "watch", heartbeatAt: expect.any(String), stoppedAt: expect.any(String),
    });

    const third = start("watch", video, "--json", "--exit-on", "comment.created");
    await third.waitFor(() => /watching/.test(third.err()));
    await S.createComment(dir, nc("d", 4));
    expect(await third.exited).toBe(0);
    expect(third.lines().map((l) => JSON.parse(l).seq)).toEqual([5]);
  });

  it("--since and --tail ignore the saved cursor; named cursors are independent", async () => {
    const { dir } = await S.openReview(video);
    await S.createComment(dir, nc("a"));
    await S.createComment(dir, nc("b", 2));
    const seed = start("watch", video, "--json");
    await seed.waitFor(() => seed.lines().length >= 3);
    seed.child.kill("SIGINT");
    await seed.exited;
    expect(JSON.parse(await fs.readFile(path.join(dir, ".cursors", "watch.json"), "utf8")).seq).toBe(3);

    const since = start("watch", video, "--json", "--since", "0");
    await since.waitFor(() => since.lines().length >= 3);
    expect(since.lines().map((l) => JSON.parse(l).seq)).toEqual([1, 2, 3]);
    since.child.kill("SIGINT");
    await since.exited;

    const other = start("watch", video, "--json", "--cursor", "other");
    await other.waitFor(() => other.lines().length >= 3);
    expect(other.lines().map((l) => JSON.parse(l).seq)).toEqual([1, 2, 3]); // own cursor: nothing saved yet
    other.child.kill("SIGINT");
    await other.exited;
    await fs.access(path.join(dir, ".cursors", "other.json"));

    const tail = start("watch", video, "--json", "--tail", "--exit-on", "thread.message");
    await tail.waitFor(() => /watching/.test(tail.err()));
    await S.addThreadMessage(dir, "c-0001", "agent", "hi");
    expect(await tail.exited).toBe(0);
    expect(tail.lines().map((l) => JSON.parse(l).seq)).toEqual([4]);
  }, 30_000);

  it("starts from the beginning when the log was recreated (cursor ahead of the log)", async () => {
    const { dir } = await S.openReview(video);
    await fs.mkdir(path.join(dir, ".cursors"), { recursive: true });
    await fs.writeFile(path.join(dir, ".cursors", "watch.json"), JSON.stringify({ seq: 99 }));
    const w = start("watch", video, "--json");
    await w.waitFor(() => w.lines().length >= 1);
    expect(w.lines().map((l) => JSON.parse(l).seq)).toEqual([1]);
    expect(w.err()).toMatch(/review recreated, starting from the beginning/);
    w.child.kill("SIGINT");
    await w.exited;
  });

  it("prints readable lines with --text and stops cleanly on SIGINT", async () => {
    const { dir } = await S.openReview(video);
    await S.createComment(
      dir,
      { anchor: { time: { start: 12.48, end: 15.2 }, region: { shape: "rect", x: 0.5, y: 0.1, w: 0.3, h: 0.25 } }, category: "framing", priority: "must", body: "Center the speaker" },
      { snapshot: Buffer.from([0xff, 0xd8]) },
    );
    const w = start("watch", video, "--text");
    await w.waitFor(() => w.lines().length >= 2);
    expect(w.lines()[1]).toBe(
      `#2 comment.created c-0001 [must/framing] 00:12.48–00:15.20 region(rect) "Center the speaker" snapshot=${path.join(dir, "snapshots", "c-0001.jpg")}`,
    );
    w.child.kill("SIGINT");
    expect(await w.exited).toBe(0);
  });
});

describe("agent commands", () => {
  it("update, reply, review, list --json, show and export work end to end", async () => {
    const { dir } = await S.openReview(video);
    await S.createComment(dir, nc("fix it"));

    expect(run("update", video, "c-0001", "--status", "in_progress", "--plan", "p").stdout).toContain("agent=in_progress");
    expect(run("update", video, "c-0001", "--status", "bogus").status).toBe(1);
    expect(run("update", video, "c-0001").stderr).toMatch(/nothing to update/);
    expect(run("reply", video, "c-0001", "done,", "I", "cut", "it").stdout).toContain("c-0001 replied");
    expect(run("reply", video, "c-0001", "--ask", "which", "one?").stdout).toContain("c-0001 asked"); // BL-073
    expect(run("review", video, "--state", "processing").status).toBe(1); // not submitted yet
    await S.submitReview(dir);
    expect(run("review", video, "--state", "processing").stdout).toContain("state=processing");
    expect(run("review", video, "--state", "reviewing").status).toBe(1);

    const list = JSON.parse(run("list", dir, "--json").stdout);
    expect(list.lastSeq).toBe(7);
    expect(list.comments[0]).toMatchObject({
      agent: { status: "in_progress", plan: "p" },
      thread: [{ author: "agent", text: "done, I cut it", asks: false }, { author: "agent", text: "which one?", asks: true }],
    });
    expect(run("list", video, "--agent-status", "prepared").stdout).not.toContain("c-0001");
    expect(JSON.parse(run("show", video, "c-0001", "--json").stdout).id).toBe("c-0001");
    expect(run("export", video).stdout).toContain("## Needs action (1)");
    expect(JSON.parse(run("export", video, "--format", "json").stdout).comments).toHaveLength(1);
  });

  it("reply --attach delivers files, --general opens a message of the agent's own (BL-089)", async () => {
    const { dir } = await S.openReview(video);
    await S.createComment(dir, nc("two options please"));
    await fs.mkdir(path.join(tmp, "vars"));
    await fs.writeFile(path.join(tmp, "vars", "a.png"), "a");
    await fs.writeFile(path.join(tmp, "vars", "b.png"), "b");
    await fs.writeFile(path.join(os.tmpdir(), `fb-outside-${process.pid}.png`), "x");
    const r = run("reply", video, "c-0001", "Two", "options", "--attach", "vars/a.png", "--label", "A", "--attach", path.join(tmp, "vars", "b.png"), "--ask");
    expect(r.stderr).toBe("");
    expect(r.stdout).toContain("c-0001 asked with 2 attachments");
    const c = await S.readComment(dir, "c-0001");
    expect(c.thread[0]).toMatchObject({ text: "Two options", asks: true, attachments: [{ path: "vars/a.png", label: "A", kind: "image" }, { path: "vars/b.png", kind: "image" }] });
    // outside the project folder: a clear error, nothing written
    const bad = run("reply", video, "c-0001", "x", "--attach", path.join(os.tmpdir(), `fb-outside-${process.pid}.png`));
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/outside the project folder/);
    await fs.rm(path.join(os.tmpdir(), `fb-outside-${process.pid}.png`), { force: true });
    expect((await S.readComment(dir, "c-0001")).thread).toHaveLength(1);
    // --general: no comment id, the whole argument list is the message
    const g = run("reply", video, "--general", "Three", "covers", "--attach", "vars/a.png", "--json");
    const opened = JSON.parse(g.stdout);
    expect(opened).toMatchObject({ id: "c-0002", openedBy: "agent", anchor: { scope: "video" }, body: "Three covers", attachmentsRoot: await fs.realpath(tmp) });
    expect(run("show", video, "c-0002").stdout).toContain("vars/a.png");
    // BL-158: listed as a message; work only when the reviewer replied to it
    const row = (...args: string[]) => run("list", video, ...args).stdout.split("\n").find((l) => l.startsWith("c-0002"));
    expect(row()).toContain("agent-message");
    expect(row("--needs-work")).toBeUndefined();
    await S.addThreadMessage(dir, "c-0002", "human", "B");
    expect(row("--needs-work")).toContain("agent-message(replied)");
    expect(run("reply", video, "c-0001").stderr).toMatch(/message is empty/);
  });

  it.each([["a comment of the owner", false], ["a message of the agent", true]])("%s: applied covers what the agent had read, and the answer says what it had not", async (_, opened) => {
    const { dir } = await S.openReview(video);
    const { id } = opened ? await S.openAgentComment(dir, "A draft.") : await S.createComment(dir, nc("title"));
    const pending = () => run("list", video, "--needs-work").stdout.includes(id);
    await S.addThreadMessage(dir, id, "human", "change the title");
    expect(run("show", video, id).stdout).toContain("change the title");
    await S.addThreadMessage(dir, id, "human", "and remove the music");
    const first = run("update", video, id, "--status", "applied");
    expect(first.stdout).toContain("and remove the music");
    expect(first.stdout).not.toContain("change the title");
    expect(first.stdout).toContain("--seen-messages");
    expect(pending()).toBe(true);
    expect(run("update", video, id, "--status", "applied").stdout.trim()).toBe(`${id} agent=applied`); // it was told
    expect(pending()).toBe(false);
    await S.addThreadMessage(dir, id, "human", "and the logo");
    const n = (await S.readComment(dir, id)).thread.length;
    expect(JSON.parse(run("update", video, id, "--status", "applied", "--seen-messages", String(n - 1), "--json").stdout).notCovered).toMatchObject([{ message: n, text: "and the logo" }]);
    expect(pending()).toBe(true);
    run("update", video, id, "--seen-messages", String(n));
    expect(pending()).toBe(false);
  });

  it.each([["show", ["c-0001"]], ["list", ["--json"]], ["export", []]])("edited after %s gave it: applied leaves it STALE and brings the new text; the second one closes it", async (command, more) => {
    const { dir } = await S.openReview(video);
    const { id } = await S.createComment(dir, nc("title in blue"));
    const row = () => run("list", video, "--needs-work").stdout.split("\n").find((l) => l.startsWith(id));
    const apply = (...o: string[]) => run("update", video, id, "--status", "applied", ...o).stdout;
    run(command, video, ...more);
    await S.updateCommentHuman(dir, id, { body: "title in green, no music" });
    await S.addThreadMessage(dir, id, "human", "and the logo");
    const told = apply();
    expect(told).toMatch(/edited/);
    expect(told).toContain("title in green, no music");
    expect(told).toContain("[1] and the logo");
    expect(row()).toContain("STALE");
    expect(apply().trim()).toBe(`${id} agent=applied`);
    expect(row()).toBeUndefined();
    await S.updateCommentHuman(dir, id, { body: "title in red" });
    expect(JSON.parse(apply("--json"))).toMatchObject({ edited: { revision: 3, body: "title in red" } });
    expect(row()).toContain("STALE");
    expect(JSON.parse(apply("--json")).edited).toBeUndefined();
    expect(row()).toBeUndefined();
  });

  it("without knowing what was given, an edited comment goes as always; more messages than there are is refused", async () => {
    const { dir } = await S.openReview(video);
    const { id } = await S.createComment(dir, nc("title in blue"));
    await S.updateCommentHuman(dir, id, { body: "title in green" });
    expect(run("update", video, id, "--status", "applied").stdout.trim()).toBe(`${id} agent=applied`);
    await S.addThreadMessage(dir, id, "human", "and the logo");
    const before = await S.readComment(dir, id);
    const r = run("update", video, id, "--status", "prepared", "--seen-messages", "2");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/has 1 message/);
    expect(await S.readComment(dir, id)).toEqual(before);
  });

  it("carry copies comments into the next version", async () => {
    const { dir } = await S.openReview(video);
    await S.createComment(dir, nc("carry me"));
    const v2 = path.join(tmp, "cut_v2.mp4");
    await fs.writeFile(v2, "y");
    const r = run("carry", video, v2);
    expect(r.stdout).toContain("carried 1 comment(s)");
    const carried = await S.listComments(S.reviewDirForVideo(v2));
    expect(carried[0].carriedFrom).toMatchObject({ review: "cut_v1", id: "c-0001" });
  });

  it("timeline prints the resolved tracks", async () => {
    const edl = path.join(root, "src", "core", "__fixtures__", "edl", "edl.json");
    const r = run("timeline", edl);
    expect(r.stdout).toMatch(/timeline from edl \(approximate\) · 7\.00s/);
    expect(r.stdout).toMatch(/cuts\s+3 segments/);
    expect(JSON.parse(run("timeline", edl, "--json").stdout).timeline.tracks.length).toBeGreaterThan(3);
    expect(run("timeline", video).status).toBe(1);
  });

  it("skill install reports a missing skill folder clearly or copies it", async () => {
    const r = run("skill", "install", "--dest", path.join(tmp, "skills"));
    const hasSkill = await fs.stat(path.join(root, "skills", "frameback-review")).then(() => true, () => false);
    if (hasSkill) expect(r.stdout).toContain(path.join(tmp, "skills", "frameback-review"));
    else expect(r.stderr).toMatch(/skill files not found/);
  });
});

describe("frameback open on a video that changed", () => {
  it("refuses with a _v(N+1) suggestion, and --force re-adopts the new file", async () => {
    await S.openReview(video);
    await fs.writeFile(video, "a re-rendered cut with other bytes");
    const refused = run("open", video, "--no-open", "--port", "0");
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/changed after it was opened/);
    expect(refused.stderr).toMatch(/cut_v2\.mp4/);
    expect(refused.stderr).toMatch(/--force/);

    const forced = start("open", video, "--no-open", "--force", "--port", "0");
    await forced.waitFor(() => /Review dir:/.test(forced.out()));
    expect(forced.err()).toMatch(/re-adopted/);
    forced.child.kill("SIGTERM");
    await forced.exited;
    const dir = S.reviewDirForVideo(video);
    expect((await S.checkVideo(dir)).changed).toBe(false);
    expect((await S.readEvents(dir)).map((e) => e.type)).toContain("review.video_adopted");
  });
});

describe("watch human-view notice", () => {
  it("warns only on a terminal without --json", () => {
    expect(humanViewNotice(true, false)).toMatch(/human view.*--json/);
    expect(humanViewNotice(true, true)).toBeNull();
    expect(humanViewNotice(false, false)).toBeNull();
  });
});

describe("frameback update: script change proposals (BL-041)", () => {
  const FIX = path.join(root, "src", "core", "__fixtures__", "script", "proposal-v1.script.json");
  async function scripted() {
    const { parseScript } = await import("../core/script.js");
    const parsed = parseScript(await fs.readFile(FIX, "utf8"));
    if (!parsed.ok) throw new Error(parsed.errors.join("; "));
    const { dir } = await S.openReview(video, { script: { script: parsed.script, status: "unverified" } });
    const c = await S.createComment(dir, { anchor: { target: { kind: "section", id: "s-hook" } }, category: "other", body: "Sharper hook" });
    return { dir, c };
  }

  it("--propose-* writes it, a wrong --propose-before is rejected, --clear-proposal removes it, watch --json shows the acceptance", async () => {
    const { dir, c } = await scripted();
    const okRun = run("update", dir, c.id, "--status", "prepared", "--propose-target", "text:s-hook:text", "--propose-before", "costs you a day", "--propose-after", "burns a full day");
    expect(okRun.stderr).toBe("");
    expect(okRun.stdout.trim()).toBe(`${c.id} agent=prepared proposal=rev1`);
    expect((await S.readComment(dir, c.id)).agent.proposal).toMatchObject({ revision: 1, before: "costs you a day", target: { kind: "text", id: "s-hook", field: "text", scriptVersion: 1 } });

    const bad = run("update", dir, c.id, "--propose-target", "text:s-hook:text", "--propose-before", "costs a day", "--propose-after", "x");
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/invalid proposal: before does not match the frozen script/);
    expect(run("update", dir, c.id, "--propose-target", "nope:s-hook", "--propose-before", "", "--propose-after", "x").status).toBe(1);
    expect(run("update", dir, c.id, "--propose-target", "section:s-hook", "--propose-after", "x").stderr).toMatch(/needs --propose-target, --propose-before and --propose-after/);

    const file = path.join(tmp, "p.json");
    await fs.writeFile(file, JSON.stringify({ target: { kind: "animation", id: "a-lt-1" }, before: "Name + role", after: "Name only" }));
    expect(run("update", dir, c.id, "--proposal-file", file).stdout.trim()).toBe(`${c.id} agent=prepared proposal=rev2`);

    await S.acceptProposal(dir, c.id, 2);
    const w = start("watch", dir, "--json", "--actor", "human", "--since", "0", "--exit-on", "review.submitted");
    await w.waitFor(() => w.lines().some((l) => JSON.parse(l).type === "comment.proposal_accepted"));
    const ev = w.lines().map((l) => JSON.parse(l)).find((e) => e.type === "comment.proposal_accepted");
    expect(ev).toMatchObject({ actor: "human", commentId: c.id, data: { revision: 2, before: "Name + role", after: "Name only" } });
    await S.submitReview(dir);
    await w.exited;

    expect(run("update", dir, c.id, "--clear-proposal").stdout.trim()).toBe(`${c.id} agent=prepared`);
    expect((await S.readComment(dir, c.id)).agent.proposal).toBeNull();
  }, 60_000);
});

describe("frameback check-name (BL-076)", () => {
  it("exit 0 when all valid, even for paths that do not exist", () => {
    const r = run("check-name", "ia_entrevista_reel_v07.mp4", "/nowhere/ia_entrevista_reel_cover-9x16_final.jpg");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/ok .*ia_entrevista_reel_cover-9x16_final\.jpg/);
  });
  it("exit 1 with code and reason for invalid names", () => {
    const r = run("check-name", "ia_entrevista_reel_v07.mp4", "ia_entrevista_reel_cover-9x16_b_final.jpg", "Ia_x_reel_v07.mp4");
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/variant_on_final: a final drops the variant letter/);
    expect(r.stdout).toMatch(/uppercase: /);
  });
  it("--json prints one entry per name", () => {
    const r = run("check-name", "--json", "ia_entrevista_reel_v07.mp4", "ia_entrevista_reel_v7.mp4");
    expect(r.status).toBe(1);
    const j = JSON.parse(r.stdout);
    expect(j[0]).toMatchObject({ name: "ia_entrevista_reel_v07.mp4", ok: true, parsed: { version: 7 } });
    expect(j[1]).toMatchObject({ ok: false, code: "bad_version" });
    expect(j[1].reason).toMatch(/two digits/);
  });
  it("exit 2 on usage error", () => {
    expect(run("check-name").status).toBe(2);
    expect(run("check-name", "--nope", "x").status).toBe(2);
  });
});

describe("BL-141: frameback review --state reviewing", () => {
  it("gives a submitted review back with a note", async () => {
    const { dir } = await S.openReview(video);
    await S.submitReview(dir);
    expect(run("review", video, "--state", "reviewing").stderr).toMatch(/--note/);
    const r = run("review", video, "--state", "reviewing", "--note", "Nothing to change.");
    expect(r.stdout).toContain("state=reviewing round=1");
    expect((await S.listComments(dir))[0].body).toBe("Nothing to change.");
  });
});
