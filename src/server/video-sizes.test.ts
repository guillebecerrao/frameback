/** EP-010: the measured size of a video without a review is kept between restarts. */
import { expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

it("a size known from before is used while the file is the same; anything else in the cache is ignored", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fb-sizes-"));
  const video = path.join(dir, "demo_charla_reel_9x16_v01.mp4");
  await fs.writeFile(video, "not a video: ffprobe knows nothing about it");
  const st = await fs.lstat(video);
  const artifact = async (cache: string) => {
    await fs.mkdir(path.join(dir, "home/cache"), { recursive: true });
    await fs.writeFile(path.join(dir, "home/cache/video-sizes.json"), cache);
    vi.stubEnv("FRAMEBACK_HOME", path.join(dir, "home"));
    vi.resetModules(); // as after a restart
    const { videoCoverOf } = await import("./package.js");
    return (await videoCoverOf({ piece: "reel", videoAbs: video, reviewed: null, comments: async () => [], queue: { pending: {} } as never, chosenStem: () => null })).size;
  };
  const size = { width: 1080, height: 1350 };
  expect(await artifact(JSON.stringify({ [video]: { sig: `${st.mtimeMs}:${st.size}`, size } }))).toEqual(size);
  expect(await artifact(JSON.stringify({ [video]: { sig: "other", size } }))).toBeNull();
  expect(await artifact(JSON.stringify({ [video]: { sig: `${st.mtimeMs}:${st.size}`, size: { width: "x" } } }))).toBeNull();
  expect(await artifact("{ broken")).toBeNull();
  vi.unstubAllEnvs();
  await fs.rm(dir, { recursive: true, force: true });
});
