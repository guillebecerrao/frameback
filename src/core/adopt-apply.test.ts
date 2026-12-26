/**
 * BL-053 / EP-006 N11 — adopt apply, resume and undo. Synthetic fixtures only (the two in-progress layouts the owner
 * will migrate, made up). The undo proof is a full snapshot: every path, size, mtime (files and folders) and sha1.
 */
import { createHash } from "node:crypto";
import { existsSync, linkSync, realpathSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { planAdopt } from "./adopt.js";
import { AdoptError, CrashSim, applyAdopt, listAdoptLogs, resumeAdopt, undoAdopt, type LogHeader } from "./adopt-apply.js";
import { buildHelloWorldLike, buildInterviewLike, buildPreviewMadre, put } from "./__fixtures__/adopt-legacy.js";
import { resolveChainVideo, resolvePreviousReviewDir } from "./chain.js";
import { writeCursorFile } from "./presence.js";
import { listComments, openReview, readReview, reviewDirForVideo } from "./store.js";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "fb-apply-"));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

/** every entry except .frameback/: path, kind, size, mtime (files AND folders, the root included), sha1 */
function snapshot(root: string): string[] {
  const out: string[] = [`.|dir|${lstatSync(root).mtimeMs}`];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const rel = path.relative(root, abs);
      if (rel === ".frameback") continue;
      const st = lstatSync(abs);
      if (st.isDirectory()) {
        out.push(`${rel}|dir|${st.mtimeMs}`);
        walk(abs);
      } else out.push(`${rel}|file|${st.size}|${st.mtimeMs}|${createHash("sha1").update(readFileSync(abs)).digest("hex")}`);
    }
  };
  walk(root);
  return out;
}
/** Times to whole seconds, so that a restored one is exact: Node sets times with less precision than some disks keep. */
function settled(root: string): string {
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) walk(path.join(dir, e.name));
    for (const abs of [...readdirSync(dir).map((n) => path.join(dir, n)), dir]) {
      const st = lstatSync(abs);
      if (!st.isSymbolicLink()) utimesSync(abs, Math.floor(st.atimeMs / 1000), Math.floor(st.mtimeMs / 1000));
    }
  };
  walk(root);
  return root;
}
/** files only: path → sha1 */
const fileMap = (root: string) => new Map(snapshot(root).filter((l) => l.includes("|file|")).map((l) => [l.split("|")[0], l.split("|").at(-1)!] as const));
/** what a complete apply must leave: every file moved as planned with its bytes, + manifest, + .bak of each rewrite */
function expectedAfter(before: Map<string, string>, plan: Awaited<ReturnType<typeof planAdopt>>): string[] {
  const moves = plan.ops.filter((o) => o.op === "move");
  const out: string[] = [];
  for (const [rel, sha] of before) {
    let to = rel;
    for (const o of moves) if (rel === o.from || rel.startsWith(`${o.from}/`)) to = o.to + rel.slice(o.from!.length);
    out.push(`${to}|${plan.ops.some((o) => o.op === "rewrite-review" && o.to === to) ? "rewritten" : sha}`);
  }
  for (const o of plan.ops) if (o.op === "rewrite-review") out.push(`${o.backup}|${before.get(o.from!)}`);
  out.push("proyecto.json|manifest");
  return out.sort();
}
const actualAfter = (root: string, plan: Awaited<ReturnType<typeof planAdopt>>) =>
  [...fileMap(root)].map(([rel, sha]) => `${rel}|${rel === "proyecto.json" ? "manifest" : plan.ops.some((o) => o.op === "rewrite-review" && o.to === rel) ? "rewritten" : sha}`).sort();

const FIXTURES = { "interview-like": buildInterviewLike, "helloworld-like": buildHelloWorldLike } as const;
const header = (root: string, log: string) => JSON.parse(readFileSync(path.join(root, log), "utf8")) as LogHeader;
const journal = (root: string, log: string) =>
  readFileSync(path.join(root, log.replace(/\.json$/, ".journal.ndjson")), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { ev: string; i?: number });

async function expectAdoptError(p: Promise<unknown>, code: string): Promise<AdoptError> {
  const e = await p.then(() => null, (x) => x);
  expect(e).toBeInstanceOf(AdoptError);
  expect((e as AdoptError).code).toBe(code);
  return e as AdoptError;
}

/** what `frameback open <video>` does with an existing review, plus the chain links the UI follows */
async function openMoved(root: string, rel: string) {
  const video = path.join(root, ...rel.split("/"));
  const { dir, review, created } = await openReview(video);
  return {
    created,
    id: review.id,
    comments: (await listComments(dir)).map((c) => c.body),
    next: await resolveChainVideo(dir, "next").then((v) => v?.rel ?? null),
    previous: await resolvePreviousReviewDir(dir, { strict: true }).then((d) => (d ? path.relative(realpathSync(root), realpathSync(d)).split(path.sep).join("/") : null)),
  };
}

// ------------------------------------------------------------------------- round trip ----

describe("apply → undo restores the tree byte-exact (both in-progress layouts)", () => {
  for (const [name, build] of Object.entries(FIXTURES)) {
    it(name, async () => {
      const root = await build(tmp);
      const before = snapshot(settled(root));
      const plan = await planAdopt(root);
      expect(plan.status).toBe("ready");
      const r = await applyAdopt(root, { planHash: plan.planHash, quietMs: 0 });
      expect(r.state).toBe("complete");
      expect(r.applied).toBe(plan.ops.length);
      expect(r.log).toMatch(/^\.frameback\/adopt\/\d{8}T\d{9}Z-[0-9a-f]{6}\.json$/);
      // the tree changed as planned: manifest + template folders, every move landed, nothing lost
      expect(existsSync(path.join(root, "proyecto.json"))).toBe(true);
      for (const d of ["contexto", "final", "entregas"]) expect(lstatSync(path.join(root, d)).isDirectory()).toBe(true);
      for (const o of plan.ops.filter((x) => x.op === "move")) {
        expect(existsSync(path.join(root, o.to))).toBe(true);
        expect(existsSync(path.join(root, o.from!))).toBe(false);
      }
      expect((await planAdopt(root)).status).toBe("already_adopted");
      // review.json rewrites keep a .bak (the original inode)
      for (const o of plan.ops.filter((x) => x.op === "rewrite-review")) expect(existsSync(path.join(root, o.backup!))).toBe(true);
      // the log: header with every op + inverse, journal with begin/done per op and complete
      const h = header(root, r.log);
      expect(h.ops).toHaveLength(plan.ops.length);
      for (const o of h.ops) expect(o.inverse).toBeTruthy();
      expect(JSON.stringify(h)).not.toContain(tmp); // nothing absolute in the log
      const j = journal(root, r.log);
      expect(j.filter((e) => e.ev === "begin")).toHaveLength(plan.ops.length);
      expect(j.filter((e) => e.ev === "done")).toHaveLength(plan.ops.length);
      expect(j.at(-1)!.ev).toBe("complete");
      expect(existsSync(path.join(root, ".frameback/.lock"))).toBe(false);

      const u = await undoAdopt(root, r.log);
      expect(u.state).toBe("undone");
      expect(snapshot(root)).toEqual(before);
      expect((await listAdoptLogs(root)).map((l) => l.state)).toEqual(["undone"]);
      // and the same plan applies again after the undo
      expect((await planAdopt(root)).planHash).toBe(plan.planHash);
    });
  }
});

describe("after apply, `frameback open` of a moved video resumes its review (comments, next, previous)", () => {
  it("interview-like: reel_v1..v4 across entregas/reel/ and entregas/reel/anteriores/", async () => {
    const root = await buildInterviewLike(tmp);
    const plan = await planAdopt(root);
    const beforeOpen = {
      v2: (await listComments(reviewDirForVideo(path.join(root, "edit/reel_v2.mp4")))).map((c) => c.body),
      v4: (await listComments(reviewDirForVideo(path.join(root, "edit/reel_v4.mp4")))).map((c) => c.body),
    };
    await applyAdopt(root, { planHash: plan.planHash, quietMs: 0 });
    const v2 = await openMoved(root, "entregas/reel/anteriores/reel_v2.mp4");
    expect(v2).toEqual({ created: false, id: "reel_v2", comments: beforeOpen.v2, next: "entregas/reel/anteriores/reel_v3.mp4", previous: "entregas/reel/anteriores/review/reel_v1" });
    const v4 = await openMoved(root, "entregas/reel/reel_v4.mp4");
    expect(v4).toEqual({ created: false, id: "reel_v4", comments: beforeOpen.v4, next: null, previous: "entregas/reel/anteriores/review/reel_v3" });
    const v3 = await openMoved(root, "entregas/reel/anteriores/reel_v3.mp4");
    expect(v3.next).toBe("entregas/reel/reel_v4.mp4");
    // the frozen timeline source still resolves after the rewrite
    const r3 = await readReview(reviewDirForVideo(path.join(root, "entregas/reel/anteriores/reel_v3.mp4")));
    expect(existsSync(path.resolve(reviewDirForVideo(path.join(root, "entregas/reel/anteriores/reel_v3.mp4")), r3.timeline!.sourceFile!))).toBe(true);
    // the final-looking render, the covers subfolder and _reemplazados/ were left alone
    for (const f of ["edit/final_reel_v4.mp4", "edit/_reemplazados/reel_v0.mp4", "edit/thumbnail/cover_A_v1.png"]) expect(existsSync(path.join(root, f))).toBe(true);
  });

  it("helloworld-like: yt_hello-world_v1..v3", async () => {
    const root = await buildHelloWorldLike(tmp);
    const plan = await planAdopt(root);
    await applyAdopt(root, { planHash: plan.planHash, quietMs: 0 });
    expect(await openMoved(root, "entregas/yt/yt_hello-world_v3.mp4")).toEqual({
      created: false, id: "yt_hello-world_v3", comments: ["yt_hello-world_v3 comment 1"], next: null, previous: "entregas/yt/anteriores/review/yt_hello-world_v2",
    });
    expect((await openMoved(root, "entregas/yt/anteriores/yt_hello-world_v2.mp4")).next).toBe("entregas/yt/yt_hello-world_v3.mp4");
  });
});

// ---------------------------------------------------------------------------- refusals ----

describe("refusals write nothing", () => {
  it("stale plan: a source changed after the plan → plan_stale, tree untouched, no .frameback/", async () => {
    const root = await buildHelloWorldLike(tmp);
    const plan = await planAdopt(root);
    utimesSync(path.join(root, "edit/yt_hello-world_v2.mp4"), new Date("2026-11-02T00:00:00Z"), new Date("2026-11-02T00:00:00Z"));
    const before = snapshot(root);
    const e = await expectAdoptError(applyAdopt(root, { planHash: plan.planHash, quietMs: 0 }), "plan_stale");
    expect(e.details[0]).toMatch(/current planHash: [0-9a-f]{64}/);
    expect(snapshot(root)).toEqual(before);
    expect(existsSync(path.join(root, ".frameback"))).toBe(false);
  });

  it("stale plan: a new file in edit/ or a target that appeared", async () => {
    const root = await buildHelloWorldLike(tmp);
    const plan = await planAdopt(root);
    put(root, "entregas/yt/yt_hello-world_v3.mp4", "someone else");
    await expectAdoptError(applyAdopt(root, { planHash: plan.planHash, quietMs: 0 }), "plan_stale");
    expect(existsSync(path.join(root, "edit/yt_hello-world_v3.mp4"))).toBe(true);
  });

  it("a missing or malformed hash is refused", async () => {
    const root = await buildHelloWorldLike(tmp);
    await expectAdoptError(applyAdopt(root, { planHash: "" }), "no_hash");
    await expectAdoptError(applyAdopt(root, { planHash: "abc" }), "no_hash");
  });

  it("project lock held by a live process → locked", async () => {
    const root = await buildHelloWorldLike(tmp);
    const plan = await planAdopt(root);
    put(root, ".frameback/.lock/owner", { pid: process.pid, at: new Date().toISOString() });
    const before = snapshot(root);
    await expectAdoptError(applyAdopt(root, { planHash: plan.planHash, quietMs: 0 }), "locked");
    expect(snapshot(root)).toEqual(before);
    expect(existsSync(path.join(root, ".frameback/adopt"))).toBe(false);
  });

  it("a review lock (.lock) makes the plan conflicted → refused even with --only-clean for that base", async () => {
    const root = await buildHelloWorldLike(tmp);
    mkdirSync(path.join(root, "edit/review/yt_hello-world_v2/.lock"));
    const plan = await planAdopt(root);
    expect(plan.status).toBe("partial");
    expect(plan.conflicts.some((c) => c.code === "locked")).toBe(true);
    await expectAdoptError(applyAdopt(root, { planHash: plan.planHash, quietMs: 0 }), "conflicts");
  });

  it("a live agent heartbeat in a moved review → busy", async () => {
    const root = await buildHelloWorldLike(tmp);
    const rd = path.join(root, "edit/review/yt_hello-world_v2");
    await writeCursorFile(rd, "watch", { seq: 1, kind: "watch", heartbeatAt: new Date().toISOString(), ttlMs: 20_000, stoppedAt: null });
    const plan = await planAdopt(root);
    const e = await expectAdoptError(applyAdopt(root, { planHash: plan.planHash, quietMs: 0 }), "busy");
    expect(e.details.join()).toMatch(/live heartbeat/);
    // a stopped watcher is not busy (the helloworld fixture has one on v3)
    await writeCursorFile(rd, "watch", { seq: 1, kind: "watch", heartbeatAt: new Date().toISOString(), ttlMs: 20_000, stoppedAt: new Date().toISOString() });
    const plan2 = await planAdopt(root);
    expect((await applyAdopt(root, { planHash: plan2.planHash, quietMs: 0 })).state).toBe("complete");
  });

  it("a recent write in a moved review (server or agent mid-round) → busy unless the quiet window is shorter", async () => {
    const root = await buildHelloWorldLike(tmp); // reviews were just written
    const plan = await planAdopt(root);
    const e = await expectAdoptError(applyAdopt(root, { planHash: plan.planHash }), "busy");
    expect(e.details.join()).toMatch(/was written \d+ s ago/);
    expect((await applyAdopt(root, { planHash: plan.planHash, quietMs: 0 })).state).toBe("complete");
  });

  it("conflicts: refused by default; onlyClean applies the clean bases only", async () => {
    const root = await buildInterviewLike(tmp);
    put(root, "entregas/reel/anteriores/cover_reel_v1.png", "taken"); // the cover base collides
    settled(root);
    const plan = await planAdopt(root);
    expect(plan.status).toBe("partial");
    await expectAdoptError(applyAdopt(root, { planHash: plan.planHash, quietMs: 0 }), "conflicts");
    const before = snapshot(root);
    const r = await applyAdopt(root, { planHash: plan.planHash, quietMs: 0, onlyClean: true });
    expect(r.state).toBe("complete");
    expect(existsSync(path.join(root, "entregas/reel/reel_v4.mp4"))).toBe(true);
    expect(existsSync(path.join(root, "edit/cover_reel_v2.png"))).toBe(true); // held back as a whole
    expect(readFileSync(path.join(root, "entregas/reel/anteriores/cover_reel_v1.png"), "utf8")).toBe("taken");
    await undoAdopt(root, r.log);
    expect(snapshot(root)).toEqual(before);
  });

  it("already adopted and blocked plans are refused", async () => {
    const root = await buildHelloWorldLike(tmp);
    put(root, "proyecto.json", "{ not json");
    const p1 = await planAdopt(root);
    await expectAdoptError(applyAdopt(root, { planHash: p1.planHash, quietMs: 0 }), "blocked");
    put(root, "proyecto.json", { schemaVersion: 1, kind: "frameback.project", name: "x" });
    const p2 = await planAdopt(root);
    await expectAdoptError(applyAdopt(root, { planHash: p2.planHash, quietMs: 0 }), "already_adopted");
  });
});

// ------------------------------------------------------------------- crash, resume, undo ----

describe("crash mid-apply (simulated), then undo or resume", () => {
  const crashAt = (n: number, point: "before" | "mid" | "after") => (phase: string, i: number, p: string) => {
    if (phase === "apply" && i === n && p === point) throw new CrashSim(`crash at ${n} ${point}`);
  };

  for (const point of ["before", "mid", "after"] as const) {
    it(`crash ${point} op N (after several moves) → undo restores byte-exact; then plan+apply works`, async () => {
      const root = await buildInterviewLike(tmp);
      const before = snapshot(settled(root));
      const plan = await planAdopt(root);
      const n = plan.ops.findIndex((o) => o.op === "move") + 4; // 4 moves done
      await expect(applyAdopt(root, { planHash: plan.planHash, quietMs: 0, crash: crashAt(n, point) })).rejects.toBeInstanceOf(CrashSim);
      const [log] = await listAdoptLogs(root);
      expect(log.state).toBe("applying");
      // a new apply is refused while the log is unfinished
      await expectAdoptError(applyAdopt(root, { planHash: (await planAdopt(root)).planHash, quietMs: 0 }), "unfinished");
      await undoAdopt(root, log.id);
      expect(snapshot(root)).toEqual(before);
      const again = await planAdopt(root);
      expect(again.planHash).toBe(plan.planHash);
      expect((await applyAdopt(root, { planHash: again.planHash, quietMs: 0 })).state).toBe("complete");
    });

    it(`crash ${point} op N → resume completes exactly the planned tree`, async () => {
      const a = await buildInterviewLike(tmp);
      const before = snapshot(settled(a));
      const beforeFiles = fileMap(a);
      const pa = await planAdopt(a);
      const n = pa.ops.findIndex((o) => o.op === "move") + 4;
      await expect(applyAdopt(a, { planHash: pa.planHash, quietMs: 0, crash: crashAt(n, point) })).rejects.toBeInstanceOf(CrashSim);
      const [log] = await listAdoptLogs(a);
      const r = await resumeAdopt(a, log.id, { quietMs: 0 });
      expect(r.state).toBe("complete");
      expect(journal(a, r.log).map((e) => e.ev)).toContain("resume");
      expect(actualAfter(a, pa)).toEqual(expectedAfter(beforeFiles, pa));
      expect(readFileSync(path.join(a, "proyecto.json"), "utf8")).toBe(`${JSON.stringify(pa.ops.find((o) => o.op === "write-manifest")!.content, null, 2)}\n`);
      // and the resumed adopt still undoes to the original
      await undoAdopt(a, log.id);
      expect(snapshot(a)).toEqual(before);
    });
  }

  it("a file move caught half-done (linked, not unlinked) is finished by resume and dropped by undo", async () => {
    const root = await buildHelloWorldLike(tmp);
    const before = snapshot(settled(root));
    const plan = await planAdopt(root);
    const n = plan.ops.findIndex((o) => o.op === "move" && o.role === "asset");
    await expect(applyAdopt(root, { planHash: plan.planHash, quietMs: 0, crash: crashAt(n, "mid") })).rejects.toBeInstanceOf(CrashSim);
    const o = plan.ops[n];
    linkSync(path.join(root, o.from!), path.join(root, o.to)); // the crash hit between link and unlink
    const [log] = await listAdoptLogs(root);
    await undoAdopt(root, log.id);
    expect(snapshot(root)).toEqual(before);
    // same state again, this time resumed
    const p2 = await planAdopt(root);
    await expect(applyAdopt(root, { planHash: p2.planHash, quietMs: 0, crash: crashAt(n, "mid") })).rejects.toBeInstanceOf(CrashSim);
    linkSync(path.join(root, o.from!), path.join(root, o.to));
    const logs = await listAdoptLogs(root);
    expect((await resumeAdopt(root, logs.at(-1)!.id, { quietMs: 0 })).state).toBe("complete");
    expect(existsSync(path.join(root, o.from!))).toBe(false);
  });

  it("a review.json rewrite caught half-done (backup linked) is handled both ways", async () => {
    const root = await buildInterviewLike(tmp);
    const before = snapshot(settled(root));
    const plan = await planAdopt(root);
    const n = plan.ops.findIndex((o) => o.op === "rewrite-review");
    await expect(applyAdopt(root, { planHash: plan.planHash, quietMs: 0, crash: crashAt(n, "mid") })).rejects.toBeInstanceOf(CrashSim);
    const o = plan.ops[n];
    linkSync(path.join(root, o.to), path.join(root, o.backup!));
    const [log] = await listAdoptLogs(root);
    await undoAdopt(root, log.id);
    expect(snapshot(root)).toEqual(before);
  });

  it("a crashed undo is resumed by running undo again", async () => {
    const root = await buildHelloWorldLike(tmp);
    const before = snapshot(settled(root));
    const r = await applyAdopt(root, { planHash: (await planAdopt(root)).planHash, quietMs: 0 });
    await expect(undoAdopt(root, r.log, { crash: (ph, i, p) => { if (ph === "undo" && i === 5 && p === "after") throw new CrashSim("x"); } })).rejects.toBeInstanceOf(CrashSim);
    expect((await listAdoptLogs(root))[0].state).toBe("undoing");
    await undoAdopt(root, r.log);
    expect(snapshot(root)).toEqual(before);
  });
});

describe("undo stops at the first conflict and says which", () => {
  it("a file added to a created folder stops the undo there; removing it lets undo finish byte-exact", async () => {
    const root = await buildHelloWorldLike(tmp);
    const before = snapshot(settled(root));
    const r = await applyAdopt(root, { planHash: (await planAdopt(root)).planHash, quietMs: 0 });
    put(root, "contexto/nota.md", "added after adopt");
    const e = await expectAdoptError(undoAdopt(root, r.log), "stopped");
    expect(e.message).toMatch(/contexto\/ is not empty/);
    expect(existsSync(path.join(root, "edit/yt_hello-world_v3.mp4"))).toBe(true); // later ops were reverted
    expect((await listAdoptLogs(root))[0].state).toBe("undo-stopped");
    rmSync(path.join(root, "contexto/nota.md"));
    await undoAdopt(root, r.log);
    expect(snapshot(root)).toEqual(before);
  });

  it("an edited proyecto.json or review.json stops the undo before touching it", async () => {
    const root = await buildInterviewLike(tmp);
    const r = await applyAdopt(root, { planHash: (await planAdopt(root)).planHash, quietMs: 0 });
    const h = header(root, r.log);
    const rw = h.ops.find((o) => o.op === "rewrite-review")!;
    const edited = readFileSync(path.join(root, rw.to), "utf8").replace('"state"', '"state" ').replace("delivered", "closed");
    writeFileSync(path.join(root, rw.to), edited);
    const e = await expectAdoptError(undoAdopt(root, r.log), "stopped");
    expect(e.message).toMatch(/changed after adopt rewrote it/);
    expect(readFileSync(path.join(root, rw.to), "utf8")).toBe(edited); // never overwritten
    expect(existsSync(path.join(root, "proyecto.json"))).toBe(true);
  });

  it("Finder's .DS_Store in a created folder does not block the undo", async () => {
    const root = await buildHelloWorldLike(tmp);
    const before = snapshot(settled(root));
    const r = await applyAdopt(root, { planHash: (await planAdopt(root)).planHash, quietMs: 0 });
    writeFileSync(path.join(root, "final/.DS_Store"), "x");
    await undoAdopt(root, r.log);
    expect(snapshot(root)).toEqual(before);
  });
});

describe("decision 3: final-looking names are held back unless asked", () => {
  it("final_charla_v4 stays with a warning; --include-final-named plans it (different hash)", async () => {
    const root = buildPreviewMadre(tmp);
    put(root, "edit/reel_final_v4.mp4", "final-looking reel"); // BL-090: a name with a piece (reel) so it can be planned
    const p = await planAdopt(root);
    expect(p.ops.some((o) => o.from === "edit/reel_final_v4.mp4")).toBe(false);
    expect(p.warnings.find((w) => w.path === "edit/reel_final_v4.mp4")?.code).toBe("final_candidate");
    const q = await planAdopt(root, { includeFinalNamed: true });
    expect(q.ops.find((o) => o.from === "edit/reel_final_v4.mp4")?.to).toBe("entregas/reel/reel_final_v4.mp4");
    expect(q.planHash).not.toBe(p.planHash);
    await expectAdoptError(applyAdopt(root, { planHash: q.planHash, quietMs: 0 }), "plan_stale"); // the flag must match
    expect((await applyAdopt(root, { planHash: q.planHash, quietMs: 0, includeFinalNamed: true })).state).toBe("complete");
  });
});

// ------------------------------------------------------------------ real crash (SIGKILL) via the CLI ----

describe("CLI: a real SIGKILL mid-apply, then --undo / --resume", () => {
  const cli = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, ["--import", "tsx", path.join(pkgRoot, "src/cli/index.ts"), "adopt", ...args], { cwd: pkgRoot, encoding: "utf8", timeout: 60_000, env: { ...process.env, ...env } });

  it("kill after N moves → the lock of the dead process is stolen, --undo restores byte-exact, --resume completes", async () => {
    const root = await buildInterviewLike(tmp);
    const before = snapshot(settled(root));
    const plan = JSON.parse(cli([root, "--json"]).stdout);
    const n = plan.ops.findIndex((o: { op: string }) => o.op === "move") + 5;
    const killed = cli([root, "--apply", plan.planHash, "--quiet-seconds", "0"], { FRAMEBACK_TEST_ADOPT_CRASH: `apply:${n}:after` });
    expect(killed.signal).toBe("SIGKILL");
    expect(existsSync(path.join(root, ".frameback/.lock"))).toBe(true); // left behind by the dead process
    const status = cli([root, "--status"]);
    expect(status.stdout).toMatch(/applying/);
    const refused = cli([root, "--apply", plan.planHash, "--quiet-seconds", "0"]);
    expect(refused.status).toBe(2);
    expect(refused.stderr).toMatch(/\[unfinished\]/);
    const undo = cli([root, "--undo"]);
    expect(undo.status).toBe(0);
    expect(undo.stdout).toMatch(/state: undone/);
    expect(snapshot(root)).toEqual(before);

    const again = JSON.parse(cli([root, "--json"]).stdout);
    expect(again.planHash).toBe(plan.planHash);
    const killed2 = cli([root, "--apply", plan.planHash, "--quiet-seconds", "0"], { FRAMEBACK_TEST_ADOPT_CRASH: `apply:${n}:mid` });
    expect(killed2.signal).toBe("SIGKILL");
    const resumed = cli([root, "--resume", "--quiet-seconds", "0"]);
    expect(resumed.status).toBe(0);
    expect(resumed.stdout).toMatch(/state: complete/);
    expect(existsSync(path.join(root, "entregas/reel/reel_v4.mp4"))).toBe(true);
    // undo by log path alone (no <dir>)
    const logs = await listAdoptLogs(root);
    const byPath = cli(["--undo", path.join(root, logs.at(-1)!.log)]);
    expect(byPath.status).toBe(0);
    expect(snapshot(root)).toEqual(before);
  }, 120_000);

  it("stale hash exits 3 with plan_stale and writes nothing", async () => {
    const root = await buildHelloWorldLike(tmp);
    const before = snapshot(settled(root));
    const r = cli([root, "--apply", "0".repeat(64), "--quiet-seconds", "0"]);
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/plan_stale/);
    expect(snapshot(root)).toEqual(before);
    const noHash = cli([root, "--apply"]);
    expect(noHash.status).toBe(2);
    expect(noHash.stderr).toMatch(/current planHash: [0-9a-f]{64}/);
  }, 60_000);
});
