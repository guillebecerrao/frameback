/** BL-163: muted ranges per speaker in the timeline sidecar, and the "do not mute" request (PROTOCOL §6.2). */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateCommentRequest } from "./assets.js";
import { formatRequest } from "./export.js";
import { CommentRequest } from "./schema.js";
import { resolveTimeline } from "./timeline.js";
import { TIMELINE_DISPLAY_KEYS } from "./store.js";

let tmp: string;
beforeAll(async () => { tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fb-muted-")); });
afterAll(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

const multicam = { speakers: [{ id: "host", label: "Host", video: [{ file: "raw/host.mp4", at: 0 }] }, { id: "guest", label: "Guest", video: [{ file: "raw/guest.mp4", at: 0 }] }] };

async function sidecar(extra: Record<string, unknown>) {
  const dir = await fs.mkdtemp(path.join(tmp, "v-"));
  const video = path.join(dir, "talk_v1.mp4");
  await fs.writeFile(video, "x");
  await fs.writeFile(path.join(dir, "talk_v1.timeline.json"), JSON.stringify({ schemaVersion: 1, duration: 60, tracks: [], multicam, ...extra }));
  return (await resolveTimeline(video))!;
}

describe("muted in the timeline sidecar", () => {
  it("keeps valid ranges as they are", async () => {
    const tl = await sidecar({ muted: [{ speaker: "guest", start: 10, end: 12.5 }, { speaker: "host", start: 30, end: 31 }] });
    expect(tl.timeline.muted).toEqual([{ speaker: "guest", start: 10, end: 12.5 }, { speaker: "host", start: 30, end: 31 }]);
    expect(tl.warnings).toEqual([]);
  });

  it("drops only the invalid entries, with a warning; the rest of the sidecar loads", async () => {
    const tl = await sidecar({ muted: [{ speaker: "guest", start: 10, end: 9 }, { speaker: "Bad Id", start: 1, end: 2 }, { speaker: "guest", start: 20, end: 21 }] });
    expect(tl.timeline.muted).toEqual([{ speaker: "guest", start: 20, end: 21 }]);
    expect(tl.timeline.multicam?.speakers).toHaveLength(2);
    expect(tl.warnings.join("\n")).toMatch(/ignored 2 invalid muted ranges/);
  });

  it("a `muted` that is not a list is dropped with a warning", async () => {
    const tl = await sidecar({ muted: { speaker: "guest" } });
    expect(tl.timeline.muted).toBeUndefined();
    expect(tl.warnings.join("\n")).toMatch(/ignored invalid muted/);
  });

  it("warns when a range names no multicam speaker (kept: it may come later)", async () => {
    const tl = await sidecar({ muted: [{ speaker: "cohost", start: 1, end: 2 }] });
    expect(tl.timeline.muted).toHaveLength(1);
    expect(tl.warnings.join("\n")).toMatch(/muted: "cohost" is not a multicam speaker/);
  });

  it("follows the sidecar without Load it, like the lanes (BL-161)", () => {
    expect(TIMELINE_DISPLAY_KEYS).toContain("muted");
  });
});

describe("the unmute request", () => {
  const video = { subject: undefined };
  const ok = (r: unknown) => validateCommentRequest(video, CommentRequest.parse(r));

  it("piece or range, in a video review", () => {
    expect(ok({ kind: "unmute", scope: "piece", speaker: "guest" })).toBeNull();
    expect(ok({ kind: "unmute", scope: "range", speaker: "guest", start: 10, end: 12.5 })).toBeNull();
    expect(ok({ kind: "unmute", scope: "piece" })).toBeNull(); // every speaker
  });

  it("refuses a range without times, times on a whole piece, and an asset review", () => {
    expect(ok({ kind: "unmute", scope: "range", speaker: "guest", start: 10 })?.code).toBe("invalid_request");
    expect(ok({ kind: "unmute", scope: "range", speaker: "guest", start: 10, end: 10 })?.code).toBe("invalid_request");
    expect(ok({ kind: "unmute", scope: "piece", speaker: "guest", start: 1, end: 2 })?.code).toBe("invalid_request");
    const r = CommentRequest.parse({ kind: "unmute", scope: "piece" });
    expect(validateCommentRequest({ subject: { kind: "post" } } as never, r)?.code).toBe("invalid_request");
    expect(CommentRequest.safeParse({ kind: "unmute", scope: "piece", artifact: "post" }).success).toBe(false);
    expect(CommentRequest.safeParse({ kind: "unmute", scope: "some" }).success).toBe(false);
  });

  it("reads plainly for the agent", () => {
    expect(formatRequest({ kind: "unmute", scope: "piece", speaker: "guest" })).toBe("unmute guest in the whole piece");
    expect(formatRequest({ kind: "unmute", scope: "range", speaker: "guest", start: 10, end: 72.5 })).toBe("unmute guest 00:10.00–01:12.50");
    expect(formatRequest({ kind: "unmute", scope: "piece" })).toBe("unmute every speaker in the whole piece");
  });
});
