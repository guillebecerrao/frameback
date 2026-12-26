import { describe, expect, it } from "vitest";
import { parseLinks, utf8Bytes } from "./contextNotes";

describe("parseLinks", () => {
  it("takes http(s) links one per line or space-separated, drops duplicates, reports the rest", () => {
    expect(parseLinks("https://example.com/a\n\nhttp://example.org  https://example.com/a")).toEqual({ urls: ["https://example.com/a", "http://example.org"], invalid: [] });
    expect(parseLinks("mira esto https://example.com javascript:alert(1) file:///etc/passwd https://u:p@example.com").invalid).toEqual(["mira", "esto", "javascript:alert(1)", "file:///etc/passwd", "https://u:p@example.com"]);
    expect(parseLinks("   ")).toEqual({ urls: [], invalid: [] });
  });
  it("counts UTF-8 bytes", () => {
    expect(utf8Bytes("ñ")).toBe(2);
  });
});
