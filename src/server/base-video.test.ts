import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveBaseVideo } from "./base-video.js";
import type { ProjectManifest } from "../core/project.js";

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "bv-")); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });
const touch = async (rel: string) => { await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true }); await fs.writeFile(path.join(dir, rel), "x"); };
const man = (finals: unknown): ProjectManifest => ({ schemaVersion: 1, kind: "frameback.project", name: "p", finals }) as unknown as ProjectManifest;

describe("BL-101 rework 2 · baseVideo always carries its version", () => {
  const S = "demo_saludo_reel";
  const FINAL = `final/reel/${S}_final.mp4`;

  it("flat layout (pre BL-090, the real case): final video -> stem of finals.reel.video.from, with _v03", async () => {
    for (const f of [`entregas/${S}_v03.mp4`, `entregas/anteriores/${S}_v02.mp4`, `entregas/anteriores/${S}_v01.mp4`, FINAL]) await touch(f);
    const m = man({ reel: { video: { file: FINAL, from: `entregas/${S}_v03.mp4`, at: "2026-12-18T01:49:15.115Z" } } });
    expect(await resolveBaseVideo(dir, m, "reel", FINAL)).toBe(`${S}_v03`);
  });

  it("piece-folder layout: final video -> the pointer's versioned stem", async () => {
    const P = "demo_taller_reel-1-hook";
    const F = `final/reel-1-hook/${P}_final.mp4`;
    for (const f of [`entregas/reel-1-hook/${P}_v02.mp4`, F]) await touch(f);
    const m = man({ "reel-1-hook": { video: { file: F, from: `entregas/reel-1-hook/${P}_v02.mp4`, at: "x" } } });
    expect(await resolveBaseVideo(dir, m, "reel-1-hook", F)).toBe(`${P}_v02`);
  });

  it("missing pointer: highest _vNN of the piece in the flat entregas / anteriores", async () => {
    for (const f of [`entregas/${S}_v03.mp4`, `entregas/anteriores/${S}_v04.mp4`, `entregas/${S}_v03.srt`, `entregas/other_reel_v09.mp4`, FINAL]) await touch(f);
    expect(await resolveBaseVideo(dir, man(undefined), "reel", FINAL)).toBe(`${S}_v04`);
  });

  it("broken pointer (no version in `from`): falls back to the piece folder", async () => {
    const P = "demo_taller_reel-1-hook";
    const F = `final/reel-1-hook/${P}_final.mp4`;
    for (const f of [`entregas/reel-1-hook/${P}_v01.mp4`, `entregas/reel-1-hook/${P}_v02.mp4`, F]) await touch(f);
    const m = man({ "reel-1-hook": { video: { file: F, from: `entregas/reel-1-hook/${P}.mp4` } } });
    expect(await resolveBaseVideo(dir, m, "reel-1-hook", F)).toBe(`${P}_v02`);
  });

  it("nothing resolvable: null (never a stem without a version)", async () => {
    await touch(FINAL);
    expect(await resolveBaseVideo(dir, man(undefined), "reel", FINAL)).toBeNull();
    expect(await resolveBaseVideo(dir, man(undefined), "reel", null)).toBeNull();
  });

  it("a delivered (non-final) video keeps its own stem", async () => {
    expect(await resolveBaseVideo(dir, man(undefined), "reel", `entregas/${S}_v03.mp4`)).toBe(`${S}_v03`);
  });

  it("a pointer of another piece or a ghost file is ignored (falls back to this piece's highest version)", async () => {
    for (const f of [`entregas/${S}_v02.mp4`, FINAL]) await touch(f);
    for (const from of ["entregas/reel-2-backstage/reel-2-backstage_v09.mp4", "entregas/ghost_v99.mp4"]) {
      const m = man({ reel: { video: { file: FINAL, from } } });
      expect(await resolveBaseVideo(dir, m, "reel", FINAL)).toBe(`${S}_v02`);
    }
    expect(await resolveBaseVideo(dir, man({ reel: { video: { from: "entregas/ghost_v99.mp4" } } }), "reel", FINAL.replace(S, "empty"))).toBeNull();
  });

  it("`reel_final_v05` is not a delivered version", async () => {
    expect(await resolveBaseVideo(dir, man(undefined), "reel", "final/reel/reel_final_v05.mp4")).toBeNull();
  });
});
