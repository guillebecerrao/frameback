/**
 * BL-137 (PROTOCOL §10.12): the owner edits the post text and saves the next version. What is on disk after every save,
 * what the agent is told, and the attacks: races, symlinks, size, control characters, CSRF, reviewer. Temp projects only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startServer, type RunningServer } from "./index.js";
import { DeviceStore } from "./devices.js";
import { ownerCookieName, shareCookieName, type ShareNetwork } from "./share.js";
import { formatEventText } from "../cli/format.js";
import { createComment, listComments, readEvents, readOwnerEdit, readReview, setReviewState, submitReview, withLock, OWNER_EDIT_FILE, type PackageResponse, type PostTextState, type ReviewBundle, type SavePostTextResponse } from "../core/index.js";

const PROJECT = "2026-11-22_ia_charla";
const D = "entregas/reel";
const POSTS = `${D}/publicacion/post`;
const OLD = `${D}/anteriores/publicacion/post`;
const stem = (v: number) => `ia_charla_reel_post_v${String(v).padStart(2, "0")}`;
const TEXT = "## Instagram\n\nThree rounds became one.\n\n#editing\n\n## My network\n  keep me  \n\n## YouTube title\nFrom three rounds to one\n";

let tmp: string;
let root: string;
let server: RunningServer | null;
const P = (rel: string) => path.join(root, PROJECT, ...rel.split("/"));
const put = async (rel: string, data: string) => {
  await fs.mkdir(path.dirname(P(rel)), { recursive: true });
  await fs.writeFile(P(rel), data);
};
const read = (rel: string) => fs.readFile(P(rel), "utf8");
const texts = async () => (await fs.readdir(P(POSTS))).filter((n) => n !== "review").sort();

interface Res { status: number; json: any } // eslint-disable-line @typescript-eslint/no-explicit-any
function request(method: string, p: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: server!.port, path: p, method, headers: { Host: `127.0.0.1:${server!.port}`, "Content-Type": "application/json", ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString();
        let json: unknown = text;
        try { json = JSON.parse(text); } catch { /* html */ }
        resolve({ status: res.statusCode ?? 0, json });
      });
    });
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}
const open = async (v: number, dir = POSTS) => {
  const r = await request("POST", "/api/project/open-review", { path: PROJECT, file: `${dir}/${stem(v)}.md` });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  return r.json.rid as string;
};
const url = (rid: string) => `/api/reviews/${rid}/post-text`;
const state = async (rid: string) => (await request("GET", url(rid))).json as PostTextState;
const body = (s: PostTextState, text: string, id = "instagram") => ({ base: { name: s.base.name, hash: s.base.hash }, blocks: [{ id, text }] });
const save = async (rid: string, text: string, id?: string) => request("POST", url(rid), body(await state(rid), text, id));
const pkg = async () => ((await request("GET", `/api/project/package?path=${PROJECT}&piece=reel`)).json as PackageResponse).pieces[0].elements.find((e) => e.key === "post")!;
const approve = (file: string) => request("POST", "/api/project/final", { path: PROJECT, file });

beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "fb-post-text-")));
  root = path.join(tmp, "root");
  await put("proyecto.json", JSON.stringify({ schemaVersion: 1, kind: "frameback.project", name: "Demo", pieces: [{ id: "reel" }] }));
  await put(`${POSTS}/${stem(1)}.md`, TEXT);
  server = await startServer({ port: 0, serveWeb: false, root });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await server?.close();
  server = null;
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("saving", () => {
  it("creates the next version; the agent's file and the blocks nobody touched stay identical", async () => {
    const rid = await open(1);
    const r = await save(rid, "Edited by hand.\n\n#new");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toEqual({ saved: true, name: `${stem(2)}.md`, version: 2, rid: stem(2), approve: { path: PROJECT, file: `${POSTS}/${stem(2)}.md`, seen: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) } });
    expect(await read(`${POSTS}/${stem(1)}.md`)).toBe(TEXT);
    expect(await read(`${POSTS}/${stem(2)}.md`)).toBe(TEXT.replace("Three rounds became one.\n\n#editing", "Edited by hand.\n\n#new"));
    expect(await texts()).toEqual([`${stem(1)}.md`, `${stem(2)}.md`]); // no temp files
  });

  it("nothing different: no version", async () => {
    const rid = await open(1);
    const r = await save(rid, "\nThree rounds became one.\r\n\r\n#editing\n\n");
    expect(r.json).toMatchObject({ saved: false, version: 1, rid });
    expect(await texts()).toEqual([`${stem(1)}.md`]);
  });

  it("the number is above archived versions, lettered variants and review folders; an archived base is saved in the current folder", async () => {
    const rid = await open(1);
    await put(`${OLD}/${stem(3)}.md`, TEXT);
    expect((await state(rid)).base.version).toBe(3); // the newest text, wherever it is
    await fs.mkdir(P(`${OLD}/review/${stem(5)}`), { recursive: true });
    await put(`${POSTS}/ia_charla_reel_post_b_v06.md`, TEXT);
    expect((await save(rid, "a")).json).toMatchObject({ saved: true, version: 7 });
    expect(await texts()).toContain(`${stem(7)}.md`);
  });

  it("texts next to the video (old layout) and a loose file outside a project work too", async () => {
    await put(`${D}/ia_charla_reel_post_v02.md`, TEXT);
    const rid = await open(2, D);
    expect((await save(rid, "a")).json).toMatchObject({ version: 3, approve: { file: `${D}/${stem(3)}.md` } });
    const loose = path.join(tmp, "loose", `${stem(1)}.md`);
    await fs.mkdir(path.dirname(loose));
    await fs.writeFile(loose, TEXT);
    const other = (await request("POST", "/api/reviews", { video: loose })).json.rid as string;
    expect((await save(other, "b")).json).toMatchObject({ saved: true, version: 2, approve: null });
    expect(await fs.readFile(path.join(tmp, "loose", `${stem(2)}.md`), "utf8")).toContain("b");
  });

  it("says who wrote each version, and the mark never touches the text", async () => {
    const rid = await open(1);
    const next = (await save(rid, "mine")).json as SavePostTextResponse;
    const mark = await readOwnerEdit(P(`${POSTS}/review/${stem(2)}`));
    expect(mark).toMatchObject({ by: "owner", from: stem(1) });
    const b = (await request("GET", `/api/reviews/${next.rid}`)).json as ReviewBundle;
    expect(b.asset).toMatchObject({ kind: "post", edited: mark });
    expect(b.versions.map((v) => [v.name, v.edited ?? false, v.rid])).toEqual([[`${stem(1)}.md`, false, rid], [`${stem(2)}.md`, true, stem(2)]]);
    expect((await request("GET", `/api/reviews/${rid}`)).json.asset).toMatchObject({ edited: null, blocks: [{ text: "Three rounds became one.\n\n#editing" }, {}, {}] });
    expect(await pkg()).toMatchObject({ version: 2, edited: mark });
    expect(await read(`${POSTS}/${stem(2)}.md`)).not.toContain("owner");
  });
});

describe("what the agent is told", () => {
  it("the replaced review ends with nextVideo + edited; the new one opens with it and carries the open comments", async () => {
    const rid = await open(1);
    const dir = P(`${POSTS}/review/${stem(1)}`);
    const c = await createComment(dir, { anchor: { target: { kind: "copy", id: "instagram", quote: "Three rounds" } }, category: "caption", priority: "should", body: "shorter" } as never);
    await submitReview(dir);
    await save(rid, "Edited.");
    const edited = { by: "owner", from: stem(1), at: expect.any(String) };
    const last = (await readEvents(dir)).at(-1)!;
    expect(last).toMatchObject({ type: "review.state", actor: "human", data: { state: "delivered", nextVideo: `../../${stem(2)}.md`, edited } });
    expect(formatEventText(last, dir)).toContain(`edited by the owner from ${stem(1)}`);
    expect(await readReview(dir)).toMatchObject({ state: "delivered", nextVideo: `../../${stem(2)}.md` });
    const now = P(`${POSTS}/review/${stem(2)}`);
    expect((await readEvents(now))[0]).toMatchObject({ type: "review.opened", data: { subject: "post", edited } });
    expect(await readReview(now)).toMatchObject({ state: "reviewing", previous: stem(1) });
    expect(await listComments(now)).toMatchObject([{ body: "shorter", human: { status: "open" }, carriedFrom: { review: stem(1), id: c.id } }]);
    // the agent delivers the following version as usual
    await put(`${POSTS}/${stem(3)}.md`, TEXT);
    await setReviewState(now, "delivered", { nextVideo: P(`${POSTS}/${stem(3)}.md`), force: true });
    expect((await state(rid)).base.version).toBe(3);
    expect((await state(rid)).edited).toBeNull();
  });

  it("a request on top of the text in use can name the edited version", async () => {
    await save(await open(1), "Edited.");
    const r = await request("POST", "/api/project/requests", { path: PROJECT, kind: "redo", text: "shorter", pieces: ["reel"], asset: { kind: "redo", artifact: "post", from: "version", basedOn: stem(2) } });
    expect(r.status, JSON.stringify(r.json)).toBe(201);
    expect(r.json.asset).toMatchObject({ basedOn: stem(2) });
  });
});

describe("a final text", () => {
  it("final/ does not change until the new version is approved", async () => {
    const rid = await open(1);
    const FINAL = "final/reel/ia_charla_reel_post_final.md";
    expect((await approve(`${POSTS}/${stem(1)}.md`)).status).toBe(200);
    expect(await state(rid)).toMatchObject({ finalVersion: 1 });
    const manifest = await read("proyecto.json");
    const saved = (await save(rid, "Better.")).json as SavePostTextResponse;
    expect([await read(FINAL), await read("proyecto.json")]).toEqual([TEXT, manifest]);
    expect(await pkg()).toMatchObject({ status: "final", newer: { file: saved.approve!.file, version: 2 }, blocks: [{ text: "Three rounds became one.\n\n#editing" }, {}, {}] });
    expect((await approve(saved.approve!.file)).status).toBe(200);
    expect(await read(FINAL)).toBe(await read(`${POSTS}/${stem(2)}.md`));
    expect(await pkg()).toMatchObject({ status: "final", newer: null });
  });
});

describe("two at once", () => {
  it("two saves of the same version: one is saved, the other gets 409 and nothing is overwritten", async () => {
    const rid = await open(1);
    const s = await state(rid);
    const all = await Promise.all(["one", "two", "three"].map((t) => request("POST", url(rid), body(s, t))));
    expect(all.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    for (const r of all) if (r.status === 409) expect(r.json.code).toBe("newer_version");
    expect(await texts()).toEqual([`${stem(1)}.md`, `${stem(2)}.md`]);
    const won = ["one", "two", "three"][all.findIndex((r) => r.status === 200)];
    expect(await read(`${POSTS}/${stem(2)}.md`)).toContain(`\n${won}\n`);
    expect(await readOwnerEdit(P(`${POSTS}/review/${stem(2)}`))).not.toBeNull();
  });

  it("another server has claimed the number and not written the file yet: this save waits and gets 409", async () => {
    const rid = await open(1);
    const s = await state(rid);
    const review = (v: number) => P(`${POSTS}/review/${stem(v)}`);
    let second!: Promise<Res>;
    await withLock(review(1), async () => {
      await fs.mkdir(review(2));
      second = request("POST", url(rid), body(s, "second"));
      await Promise.race([second, new Promise((ok) => setTimeout(ok, 300))]);
      await put(`${POSTS}/${stem(2)}.md`, TEXT.replace("Three rounds", "First"));
    });
    const r = await second;
    expect([r.status, r.json.code]).toEqual([409, "newer_version"]);
    expect(await texts()).toEqual([`${stem(1)}.md`, `${stem(2)}.md`]);
  });

  it("two servers on the same folder: from one version only one save succeeds, every time", async () => {
    const rid = await open(1);
    const first = server!;
    const other = await startServer({ port: 0, serveWeb: false, root });
    try {
      server = other;
      const rid2 = await open(1);
      for (let i = 0; i < 8; i++) {
        const s = await state(rid2);
        server = first;
        const a = request("POST", url(rid), body(s, `a${i}`));
        server = other;
        const b = request("POST", url(rid2), body(s, `b${i}`));
        expect([(await a).status, (await b).status].sort()).toEqual([200, 409]);
      }
      expect((await texts()).length).toBe(9);
    } finally {
      server = first;
      await other.close();
    }
  });

  it("the base stops being the newest after the number was claimed: 409 and the claim is released", async () => {
    const rid = await open(1);
    const s = await state(rid);
    const mkdir = fs.mkdir.bind(fs);
    vi.spyOn(fs, "mkdir").mockImplementation((async (p: string, o?: object) => {
      const r = await mkdir(p, o);
      if (String(p).endsWith(`review/${stem(2)}`)) await fs.writeFile(P(`${POSTS}/${stem(3)}.md`), TEXT);
      return r;
    }) as never);
    const r = await request("POST", url(rid), body(s, "mine"));
    expect([r.status, r.json.code]).toEqual([409, "newer_version"]);
    expect(await texts()).toEqual([`${stem(1)}.md`, `${stem(3)}.md`]);
    expect(await fs.readdir(P(`${POSTS}/review`))).not.toContain(stem(2));
  });

  it("the agent delivered that version first: 409, its file intact, not marked as the owner's", async () => {
    const rid = await open(1);
    const s = await state(rid);
    await put(`${POSTS}/${stem(2)}.md`, "## Instagram\nagent\n");
    const r = await request("POST", url(rid), body(s, "owner"));
    expect([r.status, r.json.code]).toEqual([409, "newer_version"]);
    expect(await read(`${POSTS}/${stem(2)}.md`)).toBe("## Instagram\nagent\n");
    expect(await state(rid)).toMatchObject({ base: { version: 2 }, edited: null, blocks: [{ text: "agent" }] });
  });

  it("the agent delivers it in the middle of the save: exactly one file wins, and it is whole", async () => {
    const rid = await open(1);
    for (let v = 2; v < 12; v++) {
      const s = await state(rid);
      const agent = `## Instagram\nagent ${v}\n`;
      const file = `${POSTS}/${stem(s.base.version + 1)}.md`;
      const [r, a] = await Promise.all([request("POST", url(rid), body(s, `owner ${v}`)), new Promise((ok) => setTimeout(ok, v)).then(() => fs.writeFile(P(file), agent, { flag: "wx" })).then(() => true, () => false)]);
      expect(r.status).toBe(a ? 409 : 200);
      const text = await read(file);
      const mark = await readOwnerEdit(P(`${POSTS}/review/${stem(s.base.version + 1)}`));
      if (a) expect([text, mark]).toEqual([agent, null]);
      else { expect(text).toContain(`owner ${v}`); expect(mark).not.toBeNull(); }
    }
  });

  it("the base changed in place: 409 conflict", async () => {
    const rid = await open(1);
    const s = await state(rid);
    await put(`${POSTS}/${stem(1)}.md`, `${TEXT}x`);
    expect((await request("POST", url(rid), body(s, "a"))).json.code).toBe("conflict");
  });
});

describe("a disk without hard links", () => {
  const noLinks = () => vi.spyOn(fs, "link").mockRejectedValue(Object.assign(new Error("no links"), { code: "ENOTSUP" }));

  it("saves the same", async () => {
    const rid = await open(1);
    noLinks();
    expect((await save(rid, "a")).json).toMatchObject({ saved: true, version: 2 });
    expect(await texts()).toEqual([`${stem(1)}.md`, `${stem(2)}.md`]);
  });

  it("the disk fills up halfway: no cut version stays and the next save works", async () => {
    const rid = await open(1);
    noLinks();
    const openFile = fs.open.bind(fs);
    const spy = vi.spyOn(fs, "open").mockImplementation((async (p: string, ...rest: [number, number]) => {
      const fh = await openFile(p, ...rest);
      if (String(p).endsWith(`/${stem(2)}.md`) && rest[0] & 1) fh.writeFile = async () => { await fh.write("## Inst"); throw Object.assign(new Error("full"), { code: "ENOSPC" }); };
      return fh;
    }) as never);
    const r = await save(rid, "a");
    expect([r.status, r.json.code]).toEqual([507, "no_space"]);
    expect(await texts()).toEqual([`${stem(1)}.md`]);
    expect(await fs.readdir(P(`${POSTS}/review`))).toEqual([stem(1)]);
    spy.mockRestore();
    expect((await save(rid, "a")).json).toMatchObject({ saved: true, version: 2 });
  });
});

describe("attacks", () => {
  it("text that cannot be kept is refused with its reason and writes nothing", async () => {
    const rid = await open(1);
    for (const [text, status, code] of [
      ["x\n## TikTok\ny", 400, "heading_line"],
      ["a\u0000b", 400, "control_chars"],
      ["a\u001b[2J", 400, "control_chars"],
      ["\ud800", 400, "invalid_text"],
      ["x".repeat(64 * 1024), 413, "too_large"],
      ["x".repeat(70 * 1024), 413, "too_large"],
      ["é".repeat(40 * 1024), 413, "too_large"],
    ] as const) {
      const r = await save(rid, text);
      expect([r.status, r.json.code], JSON.stringify(text.slice(0, 20))).toEqual([status, code]);
    }
    expect((await save(rid, "x", "linkedin")).json.code).toBe("unknown_block");
    expect((await request("POST", url(rid), `{"a":"${"x".repeat(600 * 1024)}"}`)).status).toBe(413);
    for (const bad of [{}, { base: { name: "a", hash: "b" } }, { base: { name: "a", hash: "b" }, blocks: [], file: "../x" }]) expect((await request("POST", url(rid), bad)).status).toBe(400);
    expect((await request("POST", url(rid), { base: { name: "../../x.md", hash: "b" }, blocks: [] })).status).toBe(409);
    expect(await texts()).toEqual([`${stem(1)}.md`]);
  });

  it("HTML and scripts are kept as plain text, byte for byte", async () => {
    const evil = '<script>alert("xss")</script><img src=x onerror=alert(1)> [a](javascript:alert(1))';
    const r = await save(await open(1), evil);
    const b = (await request("GET", `/api/reviews/${r.json.rid}`)).json as ReviewBundle;
    expect(b.asset?.kind === "post" && b.asset.blocks[0].text).toBe(evil);
    expect(await read(`${POSTS}/${stem(2)}.md`)).toContain(evil);
  });

  it("symlinks: a linked folder is refused, a linked version is neither read nor written through", async () => {
    const outside = path.join(tmp, "outside");
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, "secret.md"), "## Instagram\nsecret\n");
    const rid = await open(1);
    await fs.symlink(path.join(outside, "secret.md"), P(`${POSTS}/${stem(2)}.md`));
    expect((await state(rid)).base.version).toBe(1);
    expect((await save(rid, "a")).json.version).toBe(3); // the linked name is taken, not followed
    expect(await fs.readFile(path.join(outside, "secret.md"), "utf8")).toBe("## Instagram\nsecret\n");

    const s = await state(rid);
    await fs.rename(P(POSTS), path.join(outside, "post"));
    await fs.symlink(path.join(outside, "post"), P(POSTS));
    const r = await request("POST", url(rid), body(s, "b"));
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect((await fs.readdir(path.join(outside, "post"))).filter((n) => n.endsWith(".md")).length).toBe(3);

    await fs.unlink(P(POSTS));
    await fs.rename(path.join(outside, "post"), P(POSTS));
    await fs.rename(P(`${POSTS}/review`), path.join(outside, "review"));
    await fs.symlink(path.join(outside, "review"), P(`${POSTS}/review`));
    expect((await request("POST", url(rid), body(s, "c"))).status).toBeGreaterThanOrEqual(400);
    expect((await texts()).length).toBe(3);
  });

  it("a mark left by a save that was cut does not make the agent's version the owner's", async () => {
    await save(await open(1), "mine");
    const dir = P(`${POSTS}/review/${stem(2)}`);
    expect(await readOwnerEdit(dir)).not.toBeNull();
    await fs.writeFile(P(`${POSTS}/${stem(2)}.md`), "## Instagram\nagent\n");
    expect(await readOwnerEdit(dir)).toBeNull();
  });

  it("a forged or linked mark is ignored", async () => {
    const dir = P(`${POSTS}/review/${stem(1)}`);
    await open(1);
    const sha256 = createHash("sha256").update(TEXT).digest("hex");
    for (const bad of ["{", JSON.stringify({ by: "agent", from: "x", at: "y", sha256 }), JSON.stringify({ by: "owner", sha256 }), '{"by":"owner","from":"x","at":"y"}', JSON.stringify({ by: "owner", from: "x".repeat(5000), at: "y", sha256 })]) {
      await fs.writeFile(path.join(dir, OWNER_EDIT_FILE), bad);
      expect(await readOwnerEdit(dir)).toBeNull();
    }
    await fs.rm(path.join(dir, OWNER_EDIT_FILE));
    await fs.writeFile(path.join(tmp, "mark"), JSON.stringify({ by: "owner", from: "x", at: "y", sha256 }));
    await fs.symlink(path.join(tmp, "mark"), path.join(dir, OWNER_EDIT_FILE));
    expect(await readOwnerEdit(dir)).toBeNull();
  });

  it("a foreign Origin or Host is refused; a review that is not a text has nothing to edit", async () => {
    const rid = await open(1);
    const s = await state(rid);
    expect((await request("POST", url(rid), body(s, "a"), { Origin: "http://evil.example" })).status).toBe(403);
    expect((await request("POST", url(rid), body(s, "a"), { Host: "evil.example" })).status).toBe(403);
    expect((await request("POST", url(rid), JSON.stringify(body(s, "a")), { "Content-Type": "text/plain" })).status).toBe(400);
    await put(`${D}/publicacion/cover-9x16/ia_charla_reel_cover-9x16_a_v01.jpg`, "\xff\xd8\xff\xe0");
    await fs.writeFile(P(`${D}/publicacion/cover-9x16/ia_charla_reel_cover-9x16_a_v01.jpg`), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]));
    const cover = (await request("POST", "/api/project/open-review", { path: PROJECT, file: `${D}/publicacion/cover-9x16/ia_charla_reel_cover-9x16_a_v01.jpg` })).json.rid as string;
    expect((await request("GET", url(cover))).status).toBe(400);
    expect((await request("GET", url("nope"))).status).toBe(404);
    expect(await texts()).toEqual([`${stem(1)}.md`]);
  });

  it("owner link and paired device may edit; the reviewer of that very review gets 403; no key, 401", async () => {
    await open(1);
    await server!.close();
    const TS_NAME = "demo-mac.tailnet-name.ts.net";
    const net: ShareNetwork = { links: [{ host: TS_NAME, kind: "tailscale" }], accepted: [TS_NAME], listen: [] };
    const devices = new DeviceStore(path.join(tmp, "home"));
    server = await startServer({ port: 0, serveWeb: false, root, share: "tailscale", shareNetwork: net, devicesHome: path.join(tmp, "home") });
    const rid = await open(1);
    const reviewer = { Host: TS_NAME, Cookie: `${shareCookieName(server.share!)}=${server.share!.key}` };
    const owner = { Host: TS_NAME, Cookie: `${ownerCookieName(server.share!)}=${server.share!.ownerKey}` };
    const s = await state(rid);
    expect((await request("GET", `/api/reviews/${rid}`, undefined, reviewer)).status).toBe(200);
    expect((await request("GET", url(rid), undefined, reviewer)).status).toBe(403);
    expect((await request("POST", url(rid), body(s, "reviewer"), reviewer)).status).toBe(403);
    expect((await request("POST", url(rid), body(s, "nobody"), { Host: TS_NAME })).status).toBe(401);
    expect(await texts()).toEqual([`${stem(1)}.md`]);
    expect((await request("POST", url(rid), body(s, "a"), { ...owner, Origin: "http://evil.example" })).status).toBe(403);
    const saved = await request("POST", url(rid), body(s, "from the phone"), owner);
    expect(saved.json).toMatchObject({ saved: true, version: 2 });
    expect(JSON.stringify(saved.json)).not.toContain(tmp);
    const { code } = await devices.createPairing({ ttlDays: 7 });
    const paired = await devices.redeem(code, "phone");
    if (!paired.ok) throw new Error("not paired");
    const r = await request("GET", url(rid), undefined, { Host: TS_NAME, Cookie: `frameback_device=${paired.token}` });
    expect(r.status).toBe(200);
  });
});
