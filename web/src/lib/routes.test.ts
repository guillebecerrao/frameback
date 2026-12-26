import { describe, expect, it } from "vitest";
import { formatRoute, parseRoute, projectCandidates } from "./routes";

const projects = new Set(["ia/entrevista-calle", "ia", "solo", "a b/ñ"]);
const parse = (p: string) => parseRoute(p, (x) => projects.has(x));

describe("parseRoute", () => {
  it("/ is Inicio", () => expect(parse("/")).toEqual({ kind: "home" }));
  it("/dashboard is the dashboard, and nothing under it", () => {
    expect(parse("/dashboard")).toEqual({ kind: "dashboard" });
    expect(parse("/dashboard/x")).toEqual({ kind: "error", reason: "not-found" });
  });
  it("project + section + piece", () => {
    expect(parse("/p/solo/review/reel")).toEqual({ kind: "project", project: "solo", section: "review", rest: ["reel"] });
  });
  it("longest prefix wins (a project and a folder inside another path)", () => {
    expect(parse("/p/ia/entrevista-calle/review/reel-2-x")).toEqual({ kind: "project", project: "ia/entrevista-calle", section: "review", rest: ["reel-2-x"] });
    expect(parse("/p/ia/otro/files/a")).toEqual({ kind: "error", reason: "unknown-section", project: "ia", section: "otro" });
  });
  it("files keeps the sub-path", () => {
    expect(parse("/p/solo/files/raw/clips")).toEqual({ kind: "project", project: "solo", section: "files", rest: ["raw", "clips"] });
  });
  it("a project without section defaults to review", () => {
    expect(parse("/p/solo")).toEqual({ kind: "project", project: "solo", section: "review", rest: [] });
  });
  it("URL-encoded segments are decoded", () => {
    expect(parse("/p/a%20b/%C3%B1/publish/reel")).toEqual({ kind: "project", project: "a b/ñ", section: "publish", rest: ["reel"] });
  });
  it("unknown section → error with the project", () => {
    expect(parse("/p/solo/music/x")).toEqual({ kind: "error", reason: "unknown-section", project: "solo", section: "music" });
  });
  it("project that does not exist → error", () => {
    expect(parse("/p/nope/review/reel")).toEqual({ kind: "error", reason: "no-project", project: "nope/review/reel" });
  });
  it("anything else is not found; malformed encoding too", () => {
    expect(parse("/x")).toEqual({ kind: "error", reason: "not-found" });
    expect(parse("/p")).toEqual({ kind: "error", reason: "not-found" });
    expect(parse("/p/%E0%A4%A")).toEqual({ kind: "error", reason: "not-found" });
  });
  it("traversal segments never resolve to a project", () => {
    expect(parse("/p/solo/../ia/review/x").kind).toBe("error");
  });
});

describe("formatRoute", () => {
  it("encodes each segment and keeps the slashes of the path", () => {
    expect(formatRoute("a b/ñ", "review", ["reel"])).toBe("/p/a%20b/%C3%B1/review/reel");
    expect(formatRoute("solo", "files")).toBe("/p/solo/files");
  });
  it("round-trips through parseRoute", () => {
    for (const rest of [[], ["reel"], ["raw", "a b"]]) {
      const url = formatRoute("a b/ñ", "files", rest);
      expect(parse(url)).toEqual({ kind: "project", project: "a b/ñ", section: "files", rest });
    }
  });
});

describe("projectCandidates", () => {
  it("longest first", () => expect(projectCandidates("/p/a/b/review")).toEqual(["a/b/review", "a/b", "a"]));
  it("not a project URL → none", () => expect(projectCandidates("/")).toEqual([]));
});
