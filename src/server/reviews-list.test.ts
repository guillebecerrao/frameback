import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ReviewSummary } from "../core/api.js";
import { startServer, type RunningServer } from "./index.js";

// BL-162: one review that lost its review.json must not take the whole list down
let tmp: string;
let server: RunningServer;

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-list-"));
  server = await startServer({ port: 0, serveWeb: false });
});
afterAll(async () => {
  await server.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

const register = async (name: string): Promise<ReviewSummary> => {
  const v = path.join(tmp, name);
  await fs.writeFile(v, Buffer.alloc(1000, 7));
  const res = await fetch(`${server.url}/api/reviews`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ video: v }) });
  return (await res.json()) as ReviewSummary;
};

describe("GET /api/reviews with an unreadable review", () => {
  it("lists the others and reports the one it skipped", async () => {
    const good = await register("good_v1.mp4");
    const bad = await register("bad_v1.mp4");
    await fs.rm(path.join(bad.reviewDir!, "review.json"));
    const res = await fetch(`${server.url}/api/reviews`);
    expect(res.status).toBe(200);
    const list = (await res.json()) as ReviewSummary[];
    expect(list.map((s) => s.rid)).toEqual([good.rid]);
    expect(res.headers.get("x-frameback-skipped")).toBe(bad.rid);
  });
});
