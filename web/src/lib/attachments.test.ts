import { describe, expect, it } from "vitest";
import { attachmentEntry, attachmentTitle, attachmentUrl, findAttachment, hidesBody, thumbKind } from "./attachments";

describe("attachments (BL-089)", () => {
  it("addresses files by position, never by path", () => {
    expect(attachmentUrl("reel v1", "c-0003", { message: 2, index: 1 })).toBe("/media/reel%20v1/attachments/c-0003/2/1");
    expect(attachmentUrl("r", "c-0003", { message: 0, index: 0 }, { download: true })).toBe("/media/r/attachments/c-0003/0/0?download=1");
  });

  it("thumbnails: inline images and videos, a card for the rest (svg is never an image)", () => {
    expect(thumbKind({ path: "a/b.png", kind: "image" })).toBe("image");
    expect(thumbKind({ path: "x.svg", kind: "image" })).toBe("card");
    expect(thumbKind({ path: "draft.mp4", kind: "video" })).toBe("video");
    expect(thumbKind({ path: "notes.md", kind: "text" })).toBe("card");
    expect(thumbKind({ path: "brief.pdf", kind: "pdf" })).toBe("card");
  });

  it("titles and preview entries", () => {
    expect(attachmentTitle({ path: "v/b.png", label: "B · contrast" })).toBe("B · contrast");
    expect(attachmentTitle({ path: "v/b.png" })).toBe("b.png");
    expect(attachmentEntry({ path: "v/b.png", kind: "image" }, { size: 10 })).toMatchObject({ name: "b.png", type: "file", media: "image", size: 10, class: "other" });
  });

  it("finds the latest agent message that carries a path", () => {
    const thread = [
      { author: "agent" as const, at: "", text: "a", attachments: [{ path: "a.png" }] },
      { author: "human" as const, at: "", text: "b" },
      { author: "agent" as const, at: "", text: "c", attachments: [{ path: "b.png" }, { path: "a.png" }] },
    ];
    expect(findAttachment(thread, "a.png")).toEqual({ message: 2, index: 1 });
    expect(findAttachment(thread, "zz.png")).toBeNull();
  });

  it("an agent-opened comment does not repeat its body", () => {
    expect(hidesBody({ openedBy: "agent", thread: [{ author: "agent", at: "", text: "x" }] })).toBe(true);
    expect(hidesBody({ thread: [{ author: "agent", at: "", text: "x" }] })).toBe(false);
  });
});
