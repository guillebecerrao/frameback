import { describe, expect, it } from "vitest";
import { CAPABILITY_ACTIONS, CAPABILITY_MATRIX, PRINCIPALS, can, capabilitiesOf, mayCall, routeAction, type CapabilityAction, type Principal } from "./capabilities.js";
import { remoteAllowed } from "./share.js";

/** EP-006 §9, written out independently of the implementation: [action, local, owner, reviewer]. */
const SPEC: [CapabilityAction, boolean, boolean, boolean][] = [
  ["review", true, true, true],
  ["projects.read", true, true, false],
  ["files.read", true, true, false],
  ["review.open", true, true, false],
  ["upload.raw", true, true, false],
  ["final.approve", true, true, false],
  ["adopt.plan", true, true, false],
  ["adopt.apply", true, false, false],
  ["adopt.undo", true, false, false],
  ["publish.package", true, true, false],
  ["publish.social", true, true, false],
  ["project.create", true, true, false],
  ["folder.create", true, true, false],
  ["context.write", true, true, false],
  ["request.create", true, true, false],
  ["devices.manage", true, false, false],
  ["post.edit", true, true, false],
  ["space.manage", true, true, false],
  ["review.sidecars", true, true, false],
  ["review.register", true, false, false],
  ["review.video-info", true, false, false],
  ["share.links", true, false, false],
  ["health", true, false, false],
  ["files.delete", false, false, false],
  ["files.move", false, false, false],
  ["files.rename", false, false, false],
  ["process.exec", false, false, false],
];

describe("can(principal, action) — EP-006 §9 matrix", () => {
  it("the spec table covers every action exactly once", () => {
    expect(SPEC.map(([a]) => a).sort()).toEqual([...CAPABILITY_ACTIONS].sort());
    expect(Object.keys(CAPABILITY_MATRIX).sort()).toEqual([...CAPABILITY_ACTIONS].sort());
  });

  for (const [action, local, owner, reviewer] of SPEC) {
    const expected: Record<Principal, boolean> = { local, owner, reviewer };
    for (const p of PRINCIPALS) {
      it(`${p} ${expected[p] ? "may" : "may not"} ${action}`, () => expect(can(p, action)).toBe(expected[p]));
    }
  }

  it("default deny: unknown principals, actions and prototype keys", () => {
    for (const p of [undefined, null, "", "admin", "LOCAL", "__proto__", "constructor", 1, {}]) {
      for (const a of CAPABILITY_ACTIONS) expect(can(p, a)).toBe(false);
    }
    for (const a of [undefined, null, "", "delete", "toString", "__proto__", "hasOwnProperty", "review ", 0]) {
      for (const p of PRINCIPALS) expect(can(p, a)).toBe(false);
    }
  });

  it("least privilege invariants", () => {
    for (const a of CAPABILITY_ACTIONS) {
      if (can("reviewer", a)) expect(can("owner", a)).toBe(true);
      if (can("owner", a)) expect(can("local", a)).toBe(true);
    }
    expect(capabilitiesOf("reviewer")).toEqual(["review"]);
    expect(capabilitiesOf("nobody")).toEqual([]);
    expect(capabilitiesOf("local")).not.toContain("process.exec");
  });

  it("the matrix is frozen", () => {
    expect(Object.isFrozen(CAPABILITY_MATRIX)).toBe(true);
    expect(Object.isFrozen(CAPABILITY_MATRIX.review)).toBe(true);
  });
});

describe("routeAction / mayCall — the route check before every route (BL-045)", () => {
  const ROUTES: [string, string, CapabilityAction | undefined][] = [
    ["GET", "/", "review"],
    ["GET", "/assets/index.js", "review"],
    ["GET", "/api/reviews", "review"],
    ["GET", "/api/reviews/r1", "review"],
    ["HEAD", "/media/r1/video", "review"],
    ["POST", "/api/reviews/r1/comments", "review"],
    ["POST", "/api/reviews/r1/submit", "review"],
    ["GET", "/api/reviews/r1/presence", "review"], // BL-077: read-only, the reviewer sees whether an agent listens
    ["POST", "/api/reviews/r1/presence", undefined],
    ["POST", "/api/reviews", "review.register"],
    ["POST", "/api/reviews/r1/video-info", "review.video-info"],
    ["GET", "/api/share", "share.links"],
    ["GET", "/api/health", "health"],
    ["GET", "/api/projects", "projects.read"],
    ["GET", "/api/project", "projects.read"],
    ["POST", "/api/project/open-review", "review.open"],
    ["GET", "/api/project/files", "files.read"],
    ["GET", "/media/project/file", "files.read"],
    ["HEAD", "/media/project/file", "files.read"],
    ["POST", "/api/project/uploads", "upload.raw"],
    ["PUT", "/api/uploads/u1", "upload.raw"],
    ["GET", "/api/uploads/u1", "upload.raw"],
    ["DELETE", "/api/uploads/u1", "upload.raw"],
    ["POST", "/api/project/final", "final.approve"],
    ["POST", "/api/project/final/reopen", "final.approve"],
    ["GET", "/api/project/cleanup", "space.manage"],
    ["POST", "/api/project/cleanup", "space.manage"],
    ["GET", "/api/project/archive", "space.manage"],
    ["GET", "/api/project/archive/parts", "space.manage"],
    ["GET", "/api/project/archive/copies", "space.manage"],
    ["POST", "/api/project/archive/start", "space.manage"],
    ["POST", "/api/project/archive/resume", "space.manage"],
    ["POST", "/api/project/archive/cancel", "space.manage"],
    ["GET", "/api/project/archive/release", "space.manage"],
    ["POST", "/api/project/archive/release", "space.manage"],
    ["GET", "/api/archive/disks", "space.manage"],
    ["GET", "/api/archive/folders", "space.manage"],
    ["POST", "/api/archive/folders", "space.manage"],
    ["POST", "/api/project/final/keep", "final.approve"],
    ["GET", "/api/publish", "publish.social"],
    ["GET", "/api/publish/accounts", "publish.social"],
    ["GET", "/api/project/publish", "publish.social"],
    ["POST", "/api/project/publish", "publish.social"],
    ["PUT", "/api/project/publish/settings", "publish.social"],
    ["POST", "/api/project/publish/validate", "publish.social"],
    ["POST", "/api/project/publish/refresh", "publish.social"],
    ["POST", "/api/project/publish/cancel", "publish.social"],
    ["POST", "/api/project/publish/retry", "publish.social"],
    ["POST", "/api/project/publish/close", "publish.social"],
    ["POST", "/api/project/publish/metrics", "publish.social"],
    ["GET", "/api/project/publish/posts", "publish.social"],
    ["POST", "/api/project/publish/link", "publish.social"],
    ["POST", "/api/project/publish/unlink", "publish.social"],
    ["POST", "/api/publish/connections", undefined],
    ["POST", "/api/project/adopt/plan", "adopt.plan"],
    ["POST", "/api/project/adopt/apply", "adopt.apply"],
    ["POST", "/api/project/adopt/undo", "adopt.undo"],
    // I1 (BL-087): owner and local; the reviewer's allowlist does not include them
    ["GET", "/api/me", "review"],
    ["GET", "/media/r1/previous", "review"],
    // EP-004 (BL-058): choosing a variant and the asset media are reviewer actions on a review in scope
    ["POST", "/api/reviews/r1/choice", "review"],
    ["GET", "/media/r1/asset/b", "review"],
    ["HEAD", "/media/r1/asset/b", "review"],
    ["GET", "/media/r1/asset/post", "review"],
    ["GET", "/media/r1/asset/ab", undefined],
    ["GET", "/media/r1/asset/B", undefined],
    ["POST", "/media/r1/asset/b", undefined],
    ["GET", "/api/reviews/r1/choice", undefined],
    // BL-125: peaks of an attached audio file, by position only
    ["GET", "/api/reviews/r1/comments/c-0001/attachments/0/1/waveform", "review"],
    ["POST", "/api/reviews/r1/comments/c-0001/attachments/0/1/waveform", undefined],
    ["GET", "/api/reviews/r1/comments/c-0001/attachments/0/a.mp3/waveform", undefined],
    // unmapped: denied to remote principals
    ["GET", "/api/anything", undefined],
    ["DELETE", "/api/project", undefined],
    ["POST", "/api/project/move", undefined],
    ["GET", "/API/PROJECTS", undefined],
    ["GET", "/API/HEALTH", undefined],
    ["GET", "/api/project/adopt/APPLY", undefined],
    ["POST", "/", undefined],
    ["GET", "/media/r1/whatever", undefined],
  ];
  for (const [m, p, action] of ROUTES) it(`${m} ${p} → ${action ?? "unmapped"}`, () => expect(routeAction(m, p)).toBe(action));

  it("reviewer: exactly the share.ts allowlist", () => {
    for (const [m, p] of ROUTES) expect(mayCall("reviewer", m, p), `${m} ${p}`).toBe(remoteAllowed(m, p));
  });
  it("owner: the matrix; unmapped routes denied", () => {
    for (const [m, p, action] of ROUTES) expect(mayCall("owner", m, p), `${m} ${p}`).toBe(action !== undefined && can("owner", action));
    for (const p of ["/api/project/adopt/apply", "/api/project/adopt/undo", "/api/reviews"]) expect(mayCall("owner", "POST", p)).toBe(false);
    for (const p of ["/api/share", "/api/health"]) expect(mayCall("owner", "GET", p)).toBe(false);
  });
  it("local: everything that exists today (unmapped routes keep working)", () => {
    for (const [m, p] of ROUTES) expect(mayCall("local", m, p), `${m} ${p}`).toBe(true);
  });
  it("unknown principals are denied everything", () => {
    for (const who of [undefined, "", "admin", "Owner", "__proto__"]) for (const [m, p] of ROUTES) expect(mayCall(who, m, p)).toBe(false);
  });
  it("fuzz: reviewer never exceeds the allowlist, owner never reaches a local-only action", () => {
    const methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
    const parts = ["api", "API", "media", "project", "projects", "reviews", "r1", "adopt", "apply", "undo", "plan", "share", "health", "uploads", "u1", "final", "files", "file", "video-info", "comments", "c-0001", "", "..", "%2e%2e"];
    let seed = 7;
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    for (let i = 0; i < 5000; i++) {
      const p = "/" + Array.from({ length: 1 + rnd(5) }, () => parts[rnd(parts.length)]).join("/");
      const m = methods[rnd(methods.length)];
      if (mayCall("reviewer", m, p)) expect(remoteAllowed(m, p), `${m} ${p}`).toBe(true);
      const a = routeAction(m, p);
      if (mayCall("owner", m, p)) expect(a !== undefined && can("owner", a) && !["adopt.apply", "adopt.undo", "review.register", "review.video-info", "share.links", "health"].includes(a), `${m} ${p}`).toBe(true);
    }
  });
});
