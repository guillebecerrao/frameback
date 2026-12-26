/**
 * BL-118 review fix: a reviewer cannot start unbounded ffmpeg processes through the waveform routes. A fake ffmpeg
 * (FFMPEG env) stands in for the decoder, so the test controls how long a decode takes and whether it hangs.
 */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeStats, resetDecodeStats, DECODE_CONCURRENCY } from "../core/probe.js";
import { startServer, type RunningServer } from "./index.js";

let tmp: string;
let server: RunningServer;
const FILES = 8;

const api = (p: string) => fetch(`${server.url}${p}`);

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-peaks-limit-"));
  const fake = path.join(tmp, "fake-ffmpeg");
  // a decode takes 0.3 s and yields 0.1 s of silence; FAKE_FFMPEG_HANG makes it hang (replaced by sleep: one pid to kill)
  await fs.writeFile(fake, '#!/bin/sh\nif [ -n "$FAKE_FFMPEG_HANG" ]; then exec sleep 30; fi\nsleep 0.3\nhead -c 1600 /dev/zero\n', { mode: 0o755 });
  process.env.FFMPEG = fake;
  await fs.mkdir(path.join(tmp, "raw"));
  for (let i = 0; i < FILES; i++) await fs.writeFile(path.join(tmp, "raw", `take-${i}.mp4`), `synthetic ${i}`);
  await fs.writeFile(path.join(tmp, "hang.mp4"), "synthetic hang");
  await fs.writeFile(path.join(tmp, "talk_v1.mp4"), "synthetic deliverable");
  const video = (i: number) => ({ file: `raw/take-${i}.mp4`, segments: [{ outStart: i, outEnd: i + 1, srcStart: 0 }] });
  await fs.writeFile(path.join(tmp, "talk_v1.timeline.json"), JSON.stringify({
    schemaVersion: 1, duration: 12, tracks: [],
    multicam: { speakers: [
      { id: "host", label: "Host", video: [0, 1, 2, 3].map(video) },
      { id: "guest", label: "Guest", video: [4, 5, 6, 7].map(video) },
      { id: "hung", label: "Hung", audio: { file: "hang.mp4", segments: [{ outStart: 0, outEnd: 12, srcStart: 0 }] } },
    ] },
  }));
  server = await startServer({ port: 0, serveWeb: false });
  const res = await fetch(`${server.url}/api/reviews`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ video: path.join(tmp, "talk_v1.mp4") }) });
  expect(res.status).toBe(200);
});

afterAll(async () => {
  delete process.env.FFMPEG;
  delete process.env.FAKE_FFMPEG_HANG;
  delete process.env.FRAMEBACK_DECODE_TIMEOUT_MS;
  await server?.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

describe("audio decodes are bounded", () => {
  it(`${FILES} files, 60 parallel requests with different buckets: at most ${DECODE_CONCURRENCY} decodes at once, one per file`, async () => {
    resetDecodeStats();
    const requests = Array.from({ length: 60 }, (_, i) =>
      i % 3 === 2 ? api(`/api/reviews/talk_v1/waveform?buckets=${100 + i}`) // the Audio lane shares the same cache
        : api(`/api/reviews/talk_v1/multicam/${i % 3 ? "guest" : "host"}/waveform?buckets=${100 + i}`));
    const statuses = (await Promise.all(requests)).map((r) => r.status);
    expect(statuses.every((s) => s === 200)).toBe(true);
    const stats = decodeStats();
    expect(stats.maxActive).toBeLessThanOrEqual(DECODE_CONCURRENCY);
    expect(stats.started).toBe(FILES + 1); // every take once, and the deliverable once
    // asking again (any buckets) decodes nothing
    await Promise.all([api("/api/reviews/talk_v1/multicam/host/waveform?buckets=999"), api("/api/reviews/talk_v1/waveform?buckets=77")]);
    expect(decodeStats().started).toBe(FILES + 1);
  }, 30_000);

  it("clamps absurd bucket counts", async () => {
    const huge = await (await api("/api/reviews/talk_v1/multicam/host/waveform?buckets=99999999")).json() as { buckets: number };
    expect(huge.buckets).toBe(30_000);
    const tiny = await (await api("/api/reviews/talk_v1/multicam/host/waveform?buckets=-4")).json() as { buckets: number };
    expect(tiny.buckets).toBe(50);
  });

  it("kills a hung decode at the timeout, and does not retry it at once", async () => {
    process.env.FAKE_FFMPEG_HANG = "1";
    process.env.FRAMEBACK_DECODE_TIMEOUT_MS = "400";
    resetDecodeStats();
    const t = performance.now();
    expect((await api("/api/reviews/talk_v1/multicam/hung/waveform")).status).toBe(404);
    expect(performance.now() - t).toBeLessThan(5000);
    const stats = decodeStats();
    expect(stats.killed).toBe(1);
    expect(stats.active).toBe(0);
    await new Promise((r) => setTimeout(r, 100));
    expect(() => process.kill(stats.lastPid, 0)).toThrow(); // the process is gone
    expect((await api("/api/reviews/talk_v1/multicam/hung/waveform?buckets=123")).status).toBe(404);
    expect(decodeStats().started).toBe(1); // remembered as failed: no second ffmpeg
  }, 15_000);
});
