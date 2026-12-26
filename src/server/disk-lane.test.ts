/** EP-009 (BL-147): a disk that stops answering takes one thread for files, never the four of them. */
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DiskLane } from "./disk-lane.js";

describe("one at a time", () => {
  it("never two, also through a file it opened, and one inside another does not wait for itself", async () => {
    const lane = new DiskLane(5000);
    let now = 0, most = 0;
    const op = lane.wrap(async (n: number) => {
      most = Math.max(most, ++now);
      await lane.fs.stat(os.tmpdir());
      now--;
      return n;
    });
    expect(await Promise.all(Array.from({ length: 20 }, (_, i) => op(i)))).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(most).toBe(1);
    await expect(op(1).then(() => lane.fs.stat("/nothing/here"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await op(2)).toBe(2);
  });

  it.skipIf(process.platform === "win32")("one that never answers: the rest give up, and the server still reads files", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fb-lane-"));
    const fifo = path.join(dir, "dead");
    execFileSync("mkfifo", [fifo]);
    const lane = new DiskLane(200);
    const hung = lane.fs.open(fifo, "r"); // waits in its thread until someone writes
    const rest = await Promise.allSettled(Array.from({ length: 8 }, () => lane.fs.open(fifo, "r")));
    for (const r of rest) expect(r).toMatchObject({ status: "rejected", reason: { code: "disk_silent" } });
    await fs.writeFile(path.join(dir, "other"), "alive");
    expect(await fs.readFile(path.join(dir, "other"), "utf8")).toBe("alive");
    const w = await fs.open(fifo, "w"); // the disk comes back
    await (await hung).close();
    await w.close();
    expect(await lane.fs.readFile(path.join(dir, "other"), "utf8")).toBe("alive");
    await fs.rm(dir, { recursive: true });
  });
});
