import { describe, expect, it } from "vitest";
import type { ProjectSummary } from "@core/api";
import { byActivity, filterProjects, isPending, matchesQuery, parentPath, projectChips, timeAgo } from "./home";

const proj = (over: Partial<ProjectSummary> = {}): ProjectSummary => ({ path: "a", name: "A", template: "v1", manifest: "ok", activityAt: null, ...over });

describe("search", () => {
  it("ignores case and accents in both directions", () => {
    expect(matchesQuery(proj({ name: "Entrevísta" }), "entrevista")).toBe(true);
    expect(matchesQuery(proj({ name: "Entrevista" }), "ENTREVÍSTA")).toBe(true);
    expect(matchesQuery(proj({ name: "Año nuevo" }), "ano")).toBe(true);
  });
  it("matches the path too and an empty query matches all", () => {
    expect(matchesQuery(proj({ name: "x", path: "clientes/Acmé/x" }), "acme/x")).toBe(true);
    expect(filterProjects([proj(), proj({ path: "b" })], "  ")).toHaveLength(2);
    expect(filterProjects([proj()], "zzz")).toEqual([]);
  });
});

describe("chips", () => {
  it("shows version in review, open comments and final", () => {
    expect(projectChips(proj({ currentVersion: 7, openComments: 2, hasFinal: true })).map((c) => c.text)).toEqual(["v07 in review", "2 open", "Final ✓"]);
  });
  it("marks legacy and invalid manifests", () => {
    expect(projectChips(proj({ template: "none", manifest: "none" })).map((c) => c.text)).toEqual(["No template"]);
    expect(projectChips(proj({ template: "none", manifest: "invalid" })).map((c) => c.text)).toEqual(["invalid manifest"]);
    expect(projectChips(proj())).toEqual([]);
  });
  it("pending means open comments", () => {
    expect(isPending(proj({ openComments: 1 }))).toBe(true);
    expect(isPending(proj())).toBe(false);
  });
});

describe("ordering and time", () => {
  it("sorts by activity, newest first, nulls last", () => {
    const l = byActivity([proj({ path: "b", activityAt: "2026-01-01T00:00:00Z" }), proj({ path: "n" }), proj({ path: "c", activityAt: "2026-02-01T00:00:00Z" })]);
    expect(l.map((p) => p.path)).toEqual(["c", "b", "n"]);
  });
  it("formats relative times", () => {
    const now = Date.parse("2026-11-22T12:00:00Z");
    expect(timeAgo("2026-11-22T11:59:40Z", now)).toBe("just now");
    expect(timeAgo("2026-11-22T11:30:00Z", now)).toBe("30 min ago");
    expect(timeAgo("2026-11-22T09:00:00Z", now)).toBe("3 h ago");
    expect(timeAgo("2026-11-21T09:00:00Z", now)).toBe("yesterday");
    expect(timeAgo("2026-11-18T09:00:00Z", now)).toBe("4 d ago");
    expect(timeAgo(null, now)).toBe("");
  });
  it("parentPath", () => {
    expect(parentPath("a/b/c")).toBe("a/b");
    expect(parentPath("c")).toBe("");
  });
});
