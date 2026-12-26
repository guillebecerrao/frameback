/**
 * BL-165 — the brands of a project over HTTP: in the project detail and in the review bundle (with the speaker each
 * brand goes with), warnings instead of refusals. Made-up brand ids only (public repository). Temp folders only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProjectDetail, ReviewBundle } from "../core/api.js";
import { startServer, type RunningServer } from "./index.js";

let tmp: string;
let s: RunningServer;
const PROJECT = "2026-12-01_ia_charla";

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-brands-http-"));
  const proj = path.join(tmp, PROJECT);
  await fs.mkdir(path.join(proj, "entregas", "yt"), { recursive: true });
  await fs.writeFile(path.join(proj, "proyecto.json"), JSON.stringify({
    schemaVersion: 1, kind: "frameback.project",
    marcas: [{ id: "show-alpha", papel: "principal" }, { id: "studio-beta", papel: "presenta" }, { id: "host-one", papel: "apoyo", persona: "host" }, { id: "guest-two", papel: "apoyo", persona: "guest-2" }],
  }));
  const video = path.join(proj, "entregas", "yt", "ia_charla_yt_v01.mp4");
  await fs.writeFile(video, Buffer.alloc(3000, 5));
  await fs.writeFile(path.join(proj, "entregas", "yt", "ia_charla_yt_v01.timeline.json"), JSON.stringify({
    schemaVersion: 1, duration: 60, tracks: [],
    multicam: { speakers: [{ id: "host", label: "Host", video: [{ file: "raw/host.mp4", at: 0 }] }, { id: "guest", label: "Guest", video: [{ file: "raw/guest.mp4", at: 0 }] }] },
  }));
  s = await startServer({ port: 0, serveWeb: false, root: tmp });
});
afterAll(async () => {
  await s.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

const get = async <T>(p: string) => (await (await fetch(`${s.url}${p}`)).json()) as T;

describe("brands of a project (BL-165)", () => {
  it("the project detail lists them with their role", async () => {
    const d = await get<ProjectDetail>(`/api/project?path=${encodeURIComponent(PROJECT)}`);
    expect(d.brands.brands.map((b) => [b.id, b.papel, b.persona ?? null])).toEqual([["show-alpha", "principal", null], ["studio-beta", "presenta", null], ["host-one", "apoyo", "host"], ["guest-two", "apoyo", "guest-2"]]);
    expect(d.brands.warnings).toEqual([]);
    expect(d.manifest).not.toBeNull(); // brands never make the manifest invalid
  });

  it("the review carries them, and warns about a persona that is no speaker of this video", async () => {
    const { rid } = (await (await fetch(`${s.url}/api/reviews`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ video: path.join(tmp, PROJECT, "entregas", "yt", "ia_charla_yt_v01.mp4") }) })).json()) as { rid: string };
    const b = await get<ReviewBundle>(`/api/reviews/${rid}`);
    expect(b.brands?.brands.find((x) => x.persona === "host")?.id).toBe("host-one");
    expect(b.brands?.warnings).toEqual(['guest-two goes with "guest-2", which is no speaker of this video']);
  });
});
