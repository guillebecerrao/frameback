// BL-134: what comes from the provider is text, its links are https only, and nothing is drawn before access is known.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PiecePackage } from "@core/api";
import type { LinkedPostView, ProjectMetrics, PublicationView, PublishedMetrics } from "@core/publish";
import { ApiError } from "../api/client";
import { publishErrorText } from "../hooks/usePublish";
import { LinkedCard, NumbersFoot, PostNumbers } from "./PostNumbers";
import { textEdits } from "./PublishTo";
import { PublicationCard, PublishPanel, PublishedLine, ScheduledAfterReopen, TargetRow, WhatGoesOut } from "./PublishStatus";

const XSS = `<img src=x onerror=alert(1)>`;
const target = (t: object) => ({ account: "ig", network: "instagram", accountName: "@demo", text: "", options: {}, state: "failed", url: null, error: null, closedByOwner: null, canRetry: false, canClose: false, ...t }) as PublicationView["targets"][number];
const pub = (p: object) => ({ id: "pub-1", piece: "reel", when: "2026-12-20T12:00:00Z", connection: "demo", connectionMissing: false, unverifiable: false, retryOf: null, canCancel: false, video: { from: "x_v01.mp4" }, targets: [], ...p }) as unknown as PublicationView;
const row = (t: object, retried?: PublicationView) => renderToStaticMarkup(createElement(TargetRow, { projectPath: "p", p: pub({}), t: target(t), retried, now: 0, onChanged: async () => {} }));

describe("PublishStatus", () => {
  it("draws nothing until the server says there is access and a connection", () => {
    expect(renderToStaticMarkup(createElement(PublishPanel, { projectPath: "p", pkg: { piece: "reel", elements: [] } as unknown as PiecePackage, onPackage: () => {} }))).toBe("");
    expect(renderToStaticMarkup(createElement(PublishedLine, { project: "p", piece: "reel" }))).toBe("");
  });
  it("escapes the provider's words and drops links that are not https", () => {
    const h = row({ accountName: XSS, error: { code: "rejected", message: XSS } });
    expect(h).not.toContain("<img");
    expect(h).toContain("&lt;img");
    expect(row({ state: "published", url: "javascript:alert(1)" })).not.toContain("href");
    expect(row({ state: "published", url: "https://example.com/1" })).not.toContain("href");
    expect(row({ state: "published", url: "https://www.instagram.com/reel/1/" })).toContain(`href="https://www.instagram.com/reel/1/" target="_blank" rel="noopener noreferrer"`);
  });
  it("BL-145: shows the numbers there are with their date, never a 0 for what is not available", () => {
    const m: PublishedMetrics = { publication: "pub-1", piece: "reel", account: "ig", network: "instagram", status: "ready", at: "2026-12-20T10:00:00.000Z", publishedAt: null, numbers: { views: 1234, likes: 0, comments: null, shares: null, saves: null, averageWatch: 10.02 } };
    const now = Date.parse("2026-12-20T12:00:00Z");
    const h = renderToStaticMarkup(createElement(PostNumbers, { m, now }));
    for (const x of ["Views", "1,234", "Likes", "<dd>0</dd>", "10 s", "Numbers from today"]) expect(h).toContain(x);
    expect(h).not.toMatch(/Comments|Shares|Saves/);
    const none = { views: null, likes: null, comments: null, shares: null, saves: null, averageWatch: null };
    expect(renderToStaticMarkup(createElement(PostNumbers, { m: { ...m, status: "pending", numbers: none }, now }))).toContain("No numbers yet");
    const foot = renderToStaticMarkup(createElement(NumbersFoot, { data: { path: "p", posts: [m], checkedAt: null, error: { code: "provider_error", message: XSS } }, busy: false, now, onUpdate: () => {} }));
    expect(foot).toContain("These are the last ones");
    expect(foot).not.toContain("<img");
    const l = { id: "lnk-1", piece: "reel", connection: "demo", publishedAt: null, foreign: true, targets: [{ account: "ig", accountName: XSS, network: "instagram", url: "https://www.instagram.com/reel/1/" }] } as unknown as LinkedPostView;
    const metrics: ProjectMetrics = { path: "p", posts: [{ ...m, publication: "lnk-1" }], checkedAt: null, error: null };
    const card = (o: object) => renderToStaticMarkup(createElement(LinkedCard, { projectPath: "p", l: { ...l, ...o }, metrics, now, onChanged: async () => {} }));
    expect(card({})).not.toMatch(/href|1,234|<img/);
    expect(card({ foreign: false })).toMatch(/href="https:\/\/www\.instagram\.com.*/);
    expect(card({ foreign: false })).not.toMatch(/Retry|Cancel|I checked/);
  });
  it("offers only what the server allows", () => {
    expect(row({ canRetry: true })).toContain("Retry on Instagram");
    expect(row({ canRetry: true }, pub({}))).not.toContain("Retry on");
    expect(row({ state: "checking", canClose: true })).toContain("I checked, it was not posted");
    const unconfirmed = row({ state: "checking", canClose: true, error: { code: "unconfirmed", message: XSS } });
    expect(unconfirmed).toContain("&lt;img");
    expect(unconfirmed).toContain("I checked, it was not posted");
    expect(unconfirmed).not.toContain("Retry on");
    expect(row({ canRetry: true, error: { code: "choose_date", message: "the date passed" } })).toContain("Retry on Instagram");
    expect(row({ state: "checking" })).not.toContain("I checked, it was not posted");
  });
  it("BL-135: what a retry sends is shown in full: text, options, connection, account, video, cover and date", () => {
    const p = pub({ connection: "my-brand", when: null, cover: { kind: "image", artifact: "cover-9x16", file: "final/reel/c.jpg", sha256: "0", size: 1 } });
    const t = target({ network: "tiktok", accountName: "@demo", title: "A title", text: `${XSS} the whole text`, options: { visibility: "public", previewConfirmed: true, consentGiven: true } });
    const h = renderToStaticMarkup(createElement(WhatGoesOut, { p, t, when: null, now: 0 }));
    for (const x of ["my-brand", "TikTok", "@demo", "v01", "A title", "the whole text", "Who can watch it", "Everyone", "I checked the video and the text above", "I agree to send", "Now"]) expect(h).toContain(x);
    expect(h).not.toContain("<img");
  });
  it("BL-143: says who was invited, tagged and left out, by name; not from a record of somebody else", () => {
    const people = { collaborators: ["creator.one", "left.out"], userTags: ["friend"] };
    const what = renderToStaticMarkup(createElement(WhatGoesOut, { p: pub({}), t: target(people), when: null, now: 0 }));
    for (const x of ["@creator.one, @left.out", "@friend"]) expect(what).toContain(x);
    const out = { state: "published", ...people, droppedCollaborators: [{ username: "left.out", reason: XSS }] };
    const h = row(out);
    expect(h).toMatch(/Instagram left out @left\.out/);
    expect(h).toContain("&lt;img");
    expect(h).toContain("@creator.one");
    expect(h).not.toContain("@creator.one, @left.out");
    expect(row({ state: "published" })).not.toMatch(/ollaborator|agged/);
    const foreign = renderToStaticMarkup(createElement(TargetRow, { projectPath: "p", p: pub({ foreign: true }), t: target(out), retried: undefined, now: 0, onChanged: async () => {} }));
    expect(foreign).not.toMatch(/left\.out|creator/);
  });
  it("BL-135: a record not made by this Frameback is only read, whatever it says", () => {
    const p = pub({ foreign: true, canCancel: true, targets: [target({ state: "failed", canRetry: true, canClose: true }), target({ account: "tt", network: "tiktok", state: "published", url: "https://www.tiktok.com/@x/video/1" })] });
    const h = renderToStaticMarkup(createElement(PublicationCard, { projectPath: "p", p, all: [p], now: 0, stale: null, onChanged: async () => {} }));
    expect(h).toContain("Not made by this Frameback");
    expect(h).not.toMatch(/<button|href/);
    const after = renderToStaticMarkup(createElement(ScheduledAfterReopen, { projectPath: "p", scheduled: { publications: [pub({ foreign: true, targets: [target({ state: "scheduled" })] })], complete: true } }));
    expect(after).toContain("not made by this Frameback");
    expect(after).not.toMatch(/you had scheduled|<button/);
  });
  it("says why an action was refused with the server's words, whatever the code", () => {
    const e = (code: string, message: string, body: object = {}) => publishErrorText(Object.assign(new ApiError(message, 409, code), { body }));
    expect(e("provider_error", "the post is not at the provider any more")).toBe("The post is not at the provider any more.");
    expect(e("something_new", "wait")).toBe("Wait.");
    expect(e("still_sending", "x", { retryAfter: 90 })).toContain("Try again in about 2 minutes");
    expect(e("problems", "fix these", { problems: [{ message: "choose 'visibility' for this network" }] })).toBe("Choose “Who can watch it” for this network.");
  });
  it("after reopening: what is scheduled, with its cancel only when it can be cancelled", () => {
    const html = (p: object, complete = true) => renderToStaticMarkup(createElement(ScheduledAfterReopen, { projectPath: "p", scheduled: { publications: [pub({ targets: [target({ state: "scheduled" })], ...p })], complete } }));
    expect(html({ canCancel: true })).toContain("Cancel what is scheduled");
    expect(html({})).toContain("Cancel it at the provider");
    expect(html({}, false)).toContain("could not be read");
    expect(html({ canCancel: true })).toContain("was not cancelled");
    const done = html({ targets: [target({ state: "cancelled" })] });
    expect(done).not.toContain("was not cancelled");
    expect(done).toContain("What was scheduled is cancelled");
  });
  it("offers to save only the fields that changed and have a block in the text file", () => {
    const pkg = { elements: [{ key: "post", blocks: [{ id: "instagram", heading: "Instagram", text: "a" }] }] } as unknown as PiecePackage;
    const c = { accounts: [], texts: { instagram: "b", tiktok: "new" }, titles: {}, options: {}, cover: null, when: null };
    expect(textEdits(pkg, c, ["instagram", "tiktok"])).toEqual([{ id: "instagram", label: "Instagram", text: "b", problem: null }]);
    expect(textEdits(pkg, { ...c, texts: { instagram: "a" } }, ["instagram"])).toEqual([]);
    expect(textEdits(pkg, { ...c, texts: { instagram: "x\n## y" } }, ["instagram"])[0].problem).toContain("Line 2");
  });
});
