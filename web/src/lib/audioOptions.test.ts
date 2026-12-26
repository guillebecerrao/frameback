import { describe, expect, it } from "vitest";
import type { Attachment, ThreadMessage } from "@core/schema";
import { OPTION_MEDIA_ATTR, answeredPath, attachmentGroup, formatDuration, formatLength, groupAttachments, itemsOf, mediaToPause, startPosition, wavePath } from "./audioOptions";

const att = (path: string, kind?: Attachment["kind"]): Attachment => ({ path, ...(kind ? { kind } : {}) });

describe("the component is picked by what is offered (BL-125)", () => {
  it("audio, visual and file", () => {
    expect((["audio", "image", "video", "text", "pdf", "other", undefined] as const).map((kind) => attachmentGroup({ kind }))).toEqual(
      ["audio", "visual", "visual", "file", "file", "file", "file"],
    );
  });

  it("a mixed set is split, keeping each file's address and the order of first appearance", () => {
    const set = [att("a.mp3", "audio"), att("a.png", "image"), att("b.mp3", "audio"), att("n.md", "text"), att("b.mp4", "video")];
    expect(groupAttachments(set).map((g) => [g.group, g.items.map((x) => x.index)])).toEqual([["audio", [0, 2]], ["visual", [1, 4]], ["file", [3]]]);
    expect(itemsOf(set, "visual").map((x) => x.a.path)).toEqual(["a.png", "b.mp4"]);
  });
});

describe("which option was answered", () => {
  const agent = (...paths: string[]): ThreadMessage => ({ author: "agent", at: "", text: "x", attachments: paths.map((p) => att(p, "audio")) });
  const human = (about?: string): ThreadMessage => ({ author: "human", at: "", text: "y", ...(about ? { about: { path: about } } : {}) });

  it("the latest reply about a file of that message wins", () => {
    expect(answeredPath([agent("a", "b"), human("a"), human("b"), human()], 0)).toBe("b");
    expect(answeredPath([agent("a", "b"), human()], 0)).toBeNull();
  });

  it("a file offered again belongs to the later message", () => {
    const thread = [agent("a", "b"), human("b"), agent("a", "c"), human("a")];
    expect(answeredPath(thread, 0)).toBe("b");
    expect(answeredPath(thread, 2)).toBe("a");
  });
});

describe("A/B position", () => {
  it("keeps the position, and starts over when the other file is shorter", () => {
    expect(startPosition(4.2, 10)).toBe(4.2);
    expect(startPosition(4.2, null)).toBe(4.2);
    expect(startPosition(4.2, 4)).toBe(0);
    expect(startPosition(10, 10)).toBe(0);
    expect(startPosition(NaN, 10)).toBe(0);
  });

  it("durations and wave", () => {
    expect([7.9, 62, 3723, null, Infinity].map(formatDuration)).toEqual(["0:07", "1:02", "1:02:03", "–:––", "–:––"]);
    expect([29.98, 30.02, null].map(formatLength)).toEqual(["0:30", "0:30", "–:––"]);
    expect(wavePath([0, 1])).toBe("M0.2 48.0h0.6v4.0h-0.6zM1.2 0.0h0.6v100.0h-0.6z");
  });
});

describe("only one thing plays", () => {
  const media = (option: boolean, paused = false) => ({ paused, pause() { this.paused = true; }, hasAttribute: (n: string) => option && n === OPTION_MEDIA_ATTR });
  const video = media(false), preview = media(false), a = media(true), b = media(true), idle = media(true, true);
  const all = [video, preview, a, b, idle];

  it("an option stops the other options and the review video", () => expect(mediaToPause(a, all)).toEqual([video, preview, b]));
  it("the review video stops the options, not other media", () => expect(mediaToPause(video, all)).toEqual([a, b]));
});
