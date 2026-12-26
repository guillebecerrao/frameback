// BL-134: the rules behind "Publish to…". Made-up names only.
import { describe, expect, it} from "vitest";
import type { PackageElement } from "@core/api";
import { networkLink } from "@core/publish";
import type { ProjectPublishResponse, ProviderView, PublicationView, PublishAccount, PublishCheck, PublishDuplicate, PublishOverview } from "@core/publish";
import {
  acceptedOf, attemptOf, changedFinals, createPressGuard, draftOf, duplicateKey, duplicateText, duplicatesIn, fromLocalInput, fullDate, inProgress, needsEyes, newRequestId, onNewFinal, changedText, optionLabel, problemText, problemsFor, publishView, publishedText,
  publishedVersions, retriedIn, shortWhen, startCompose, targetStatus, textNotFinal, unconfirm, versionOf, waitText, whenText, withOption, zoneName, type ViewTarget,
} from "./publishTo";

const NOW = Date.parse("2026-12-19T15:00:00Z");
const provider = {
  id: "fake", label: "Fake", profiles: true, publicUpload: true, validate: true, cancel: true, retry: true, find: true,
  networks: [
    { network: "instagram", schedule: true, cover: ["image", "frame"], titleMax: null, textMax: 2200, maxDuration: null, maxBytes: null, options: [{ id: "comments", required: false }] },
    { network: "tiktok", schedule: true, cover: ["frame"], titleMax: null, textMax: 2200, maxDuration: null, maxBytes: null, options: [{ id: "visibility", required: true, values: ["public", "private"] }, { id: "previewConfirmed", required: true, confirm: true }] },
    { network: "youtube", schedule: true, cover: [], titleMax: 100, textMax: 5000, maxDuration: null, maxBytes: null, options: [] },
  ],
} as unknown as ProviderView;
const account = (id: string, network: PublishAccount["network"], status: PublishAccount["status"] = "connected"): PublishAccount => ({ id, network, name: `@${id}`, profile: "p", status });
const ACCOUNTS = [account("ig", "instagram"), account("tt", "tiktok"), account("yt", "youtube"), account("old", "tiktok", "reconnect")];
const block = (id: string, text: string) => ({ id, heading: id, text, line: 1, chars: text.length, limit: null });
const pkg = {
  elements: [
    { key: "video", status: "final", version: 3, file: { path: "final/reel/v.mp4", name: "v.mp4" }, cover: { artifact: "cover-9x16" } },
    { key: "cover-9x16", status: "final", version: 1, file: { path: "final/reel/c.jpg", name: "c.jpg" } },
    { key: "cover-4x5", status: "in-review", version: 1, file: { path: "entregas/reel/c45.jpg", name: "c45.jpg" } },
    { key: "post", status: "final", version: 2, file: { path: "final/reel/p.md", name: "p.md" }, blocks: [block("instagram", "Hello"), block("youtube-title", "Title"), block("youtube-description", "Words")] },
  ] as unknown as PackageElement[],
};
const target = (t: Partial<ViewTarget>): ViewTarget => ({ account: "ig", network: "instagram", accountName: "@ig", text: "", options: {}, state: "published", url: "https://www.instagram.com/reel/1/", error: null, unconfirmedSince: null, closedByOwner: null, canRetry: false, canClose: false, ...t });
const pub = (p: Partial<PublicationView> & { targets: ViewTarget[] }) => ({ id: "pub-1", piece: "reel", when: null, connection: "demo", connectionMissing: false, unverifiable: false, retryOf: null, video: { from: "entregas/reel/x_reel_v01.mp4" }, ...p }) as PublicationView;

describe("what is shown", () => {
  const overview = (available: boolean[]): PublishOverview => ({ providers: [], connections: available.map((a, i) => ({ name: `c${i}`, provider: "fake", source: "file" as const, available: a })) });
  const data = (publications: PublicationView[] = [], unreadable: string[] = []): ProjectPublishResponse => ({ path: "p", settings: null, publications, linked: [], preparing: [], unreadable, refreshAfter: null });
  const final = { status: "final" as const, finalState: null };
  it("nothing for a reviewer (403: no overview), nor without connections", () => {
    expect(publishView(null, null, final)).toBeNull();
    expect(publishView(null, data(), final)).toBeNull();
    expect(publishView(overview([]), data(), final)).toBeNull();
    expect(publishView(overview([]), data([], ["x"]), final)).toBeNull();
    expect(publishView(overview([false]), data(), final)).toBeNull();
  });
  it("the button only on a final that is not reopened", () => {
    expect(publishView(overview([true]), data(), final)).toEqual({ canPublish: true });
    expect(publishView(overview([true]), data(), { status: "in-review" })).toBeNull();
    expect(publishView(overview([true]), data(), undefined)).toBeNull();
    expect(publishView(overview([true]), data(), { status: "final", finalState: { reopened: { at: "x", newer: null } } as never })).toBeNull();
  });
  it("what was published stays in sight without a connection, and after reopening", () => {
    expect(publishView(overview([]), data([pub({ targets: [target({})] })]), final)).toEqual({ canPublish: false });
    expect(publishView(overview([true]), data([pub({ targets: [target({})] })]), { status: "final", finalState: { reopened: { at: "x", newer: null } } as never })).toEqual({ canPublish: false });
  });
});

describe("dates in words", () => {
  const tz = "America/Santiago"; // GMT-3 in December
  it("says the day and the zone as that clock does", () => {
    expect(whenText("2026-12-20T12:00:00Z", NOW, tz)).toBe("Tomorrow 9:00, Santiago time");
    expect(whenText("2026-12-20T00:30:00Z", NOW, tz)).toBe("Today 21:30, Santiago time");
    expect(whenText("2026-12-20T03:05:00Z", NOW, tz)).toBe("Tomorrow 0:05, Santiago time");
    expect(shortWhen("2026-12-18T12:00:00Z", NOW, tz)).toBe("Yesterday 9:00");
    expect(shortWhen("2026-12-22T12:00:00Z", NOW, tz)).toBe("Tue 22 Dec 9:00");
    expect(shortWhen("2027-01-02T12:00:00Z", NOW, tz)).toBe("Sat 2 Jan 2027 9:00");
    expect(fullDate("2026-12-20T12:00:00Z", tz)).toBe("Sunday 20 December 2026, GMT-3");
  });
  it("names zones and reads the field", () => {
    expect([zoneName("America/New_York"), zoneName("UTC"), zoneName("Etc/UTC")]).toEqual(["New York time", "UTC", "UTC"]);
    expect(fromLocalInput("2026-12-20T09:00")).toBe(new Date(2026, 11, 20, 9).toISOString());
    expect([fromLocalInput(""), fromLocalInput("nope")]).toEqual([null, null]);
    expect([waitText(10), waitText(60), waitText(3600)]).toEqual(["less than a minute", "about 1 minute", "about 60 minutes"]);
  });
});

describe("what is sent", () => {
  const where = { path: "p", piece: "reel", connection: "demo" };
  it("starts with last time's accounts that still work, the texts and the approved cover; chooses nothing else", () => {
    const c = startCompose(pkg, ["tt", "old", "gone", "ig"], ACCOUNTS);
    expect(c.accounts).toEqual(["ig", "tt"]);
    expect(c.cover).toEqual({ kind: "image", artifact: "cover-9x16" });
    const d = draftOf(where, { ...c, accounts: ["ig", "tt", "yt"] }, ACCOUNTS, provider);
    expect(d.targets).toEqual([
      { account: "ig", text: "Hello", options: {} },
      { account: "tt", text: "", options: {} },
      { account: "yt", text: "Words", title: "Title", options: {} },
    ]);
    expect(d.when).toBeNull();
  });
  it("sends no cover when no chosen network takes it", () => {
    const c = startCompose(pkg, ["tt"], ACCOUNTS);
    expect(draftOf(where, c, ACCOUNTS, provider).cover).toBeNull();
    expect(draftOf(where, { ...c, cover: { kind: "frame", at: 1 } }, ACCOUNTS, provider).cover).toEqual({ kind: "frame", at: 1 });
  });
  it("takes back a confirmation when what was confirmed changes, and only that", () => {
    let c = withOption(withOption(startCompose(pkg, ["tt"], ACCOUNTS), "tiktok", "previewConfirmed", true), "tiktok", "visibility", "private");
    expect(unconfirm(c, provider, "instagram").options.tiktok).toEqual({ previewConfirmed: true, visibility: "private" });
    c = unconfirm(c, provider, "tiktok");
    expect(c.options.tiktok).toEqual({ visibility: "private" });
    expect(withOption(c, "tiktok", "visibility", undefined).options.tiktok).toEqual({});
  });
  it("carries the fingerprints the summary showed", () => {
    const draft = { ...where, cover: { kind: "image" as const, artifact: "cover-9x16" as const }, when: null, targets: [] };
    const check = { video: { sha256: "a".repeat(64) }, cover: { kind: "image", sha256: "b".repeat(64) } } as unknown as PublishCheck;
    expect(attemptOf(draft, check, [])).toMatchObject({ sha256: "a".repeat(64), cover: { artifact: "cover-9x16", sha256: "b".repeat(64) } });
  });
});

describe("the final changes with the dialog open", () => {
  const sha = (c: string) => c.repeat(64);
  const withFinal = (key: string, change: object) => ({ elements: pkg.elements.map((e) => (e.key === key ? { ...e, ...change } : e)) }) as typeof pkg;
  const file = (sha256: string) => ({ path: "final/reel/v.mp4", name: "v.mp4", sha256 });
  const approved = (v: string, at = "t1") => ({ from: `entregas/reel/x_reel_${v}.mp4`, at });
  it("tells which elements are not the ones on screen, by content", () => {
    const a = withFinal("video", { file: file(sha("a")), approved: approved("v01") });
    expect(changedFinals(a, a)).toEqual([]);
    expect(changedFinals(a, withFinal("video", { file: file(sha("b")), approved: approved("v02", "t2") }))).toEqual(["video"]);
    expect(changedFinals(a, withFinal("video", { file: file(sha("a")), approved: approved("v01", "t2") }))).toEqual([]); // the same file approved again
    expect(changedFinals(withFinal("cover-9x16", { approved: approved("v01") }), withFinal("cover-9x16", { approved: approved("v02", "t2") }))).toEqual(["cover-9x16"]); // approved before fingerprints
    expect(changedFinals(pkg, withFinal("post", { blocks: [block("instagram", "New")] }))).toEqual(["post"]);
    expect(changedFinals(pkg, withFinal("cover-4x5", { version: 2 }))).toEqual([]); // not a final
  });
  it("the confirmation has to be given again, what was written stays and what was not takes the new text", () => {
    let c = withOption(withOption(startCompose(pkg, ["ig", "tt"], ACCOUNTS), "tiktok", "previewConfirmed", true), "tiktok", "visibility", "private");
    c = { ...c, texts: { ...c.texts, instagram: "Mine" } };
    const next = withFinal("post", { blocks: [block("instagram", "New"), block("youtube-title", "New title"), block("youtube-description", "Words")] });
    const out = onNewFinal(c, pkg, next, provider);
    expect(out.options.tiktok).toEqual({ visibility: "private" });
    expect(out.texts.instagram).toBe("Mine");
    expect(out.titles.youtube).toBe("New title");
    expect(out.cover).toEqual(c.cover);
    expect(onNewFinal(c, pkg, withFinal("cover-9x16", { status: "in-review" }), provider).cover).toBeNull();
  });
  it("says what changed, and nothing about what was sent: it cannot know", () => {
    const text = changedText(withFinal("video", { approved: approved("v02") }), ["video"]);
    expect(text).toContain("the video is now v02");
    expect(text).not.toMatch(/sent/);
    expect(newRequestId()).toMatch(/^[0-9a-f]{32}$/);
  });
  it("says when the text that goes out is not the approved one", () => {
    const c = startCompose(pkg, ["ig"], ACCOUNTS);
    expect(textNotFinal(pkg, c, ["instagram"])).toBeNull();
    expect(textNotFinal(pkg, { ...c, texts: { ...c.texts, instagram: "Mine" } }, ["instagram"])).toContain("not approved as final");
    expect(textNotFinal(pkg, { ...c, texts: { ...c.texts, instagram: "Mine" } }, ["youtube"])).toBeNull();
    expect(textNotFinal(withFinal("post", { status: "in-review" }), c, ["instagram"])).toContain("not approved as final");
    expect(textNotFinal({ elements: [] }, c, ["instagram"])).toContain("not approved as final");
  });
});

describe("a press on the publish button", () => {
  it("counts only after the button has been in reach for a moment, each time it comes back", () => {
    let now = 0;
    const g = createPressGuard(() => now);
    expect(g.allows()).toBe(false); // never shown
    g.reachable(true);
    now = 599;
    expect(g.allows()).toBe(false);
    now = 600;
    expect(g.allows()).toBe(true);
    g.reachable(false);
    now = 5000;
    expect(g.allows()).toBe(false);
    g.reachable(true);
    now = 5100;
    g.reachable(true); // drawn again while in reach: the count goes on
    expect(g.allows()).toBe(false);
    now = 5600;
    expect(g.allows()).toBe(true);
  });
});

describe("repeated videos", () => {
  it("duplicates: nothing is accepted until it is ticked, and a new one is not covered by an old tick", () => {
    const d = (publication: string): PublishDuplicate => ({ account: "ig", publication, accountName: "@ig", connection: "demo", state: "published", when: null, url: null, certain: true, foreign: false });
    expect(acceptedOf([d("pub-1")], new Set())).toEqual([]);
    const ticked = new Set([duplicateKey(d("pub-1"))]);
    expect(acceptedOf([d("pub-1"), d("pub-2")], ticked)).toEqual([{ account: "ig", publication: "pub-1" }]);
    expect(acceptedOf([d("pub-2")], ticked)).toEqual([]);
    expect(duplicatesIn({ duplicates: [d("pub-1"), null, { account: 1 }] })).toHaveLength(1);
    expect(duplicatesIn(null)).toEqual([]);
  });
});

describe("problems", () => {
  it("uses the words on screen for an option, and shows any other message as it came", () => {
    expect(problemText({ message: "choose 'visibility' for this network" })).toBe("Choose “Who can watch it” for this network.");
    expect(problemText({ message: "the provider gives this account in more than one network" })).toBe("The provider gives this account in more than one network.");
    expect(problemText({ message: "unknown 'toString' here" })).toBe("Unknown 'toString' here.");
    expect(optionLabel("someNewThing")).toBe("Some new thing");
  });
  it("goes to its network; what fits no account is said for the whole", () => {
    const p = (a: string | null, message: string) => ({ account: a, code: "ambiguous_account", message, blocking: true });
    const list = [p("tt", "a"), p("tt", "a"), p("nobody", "b"), p(null, "c")];
    expect(problemsFor(list, ACCOUNTS, "tiktok").map((x) => x.message)).toEqual(["a"]);
    expect(problemsFor(list, ACCOUNTS, null).map((x) => x.message)).toEqual(["b", "c"]);
    // `ambiguous_account`: one id in two networks
    const twins = [account("x", "instagram"), account("x", "tiktok")];
    expect(["instagram", "tiktok", null].map((n) => problemsFor([p("x", "twice")], twins, n as "tiktok").length)).toEqual([1, 1, 0]);
  });
});

describe("states", () => {
  const p = pub({ targets: [], when: "2026-12-20T12:00:00Z" });
  const say = (t: Partial<ViewTarget>, q = p) => targetStatus(q, target(t), NOW);
  it("says each one in plain words", () => {
    expect(say({ state: "sending" }).label).toBe("Uploading");
    expect(say({ state: "scheduled" }).text).toMatch(/^Goes out tomorrow/);
    expect(say({ state: "failed", error: { code: "rejected", message: "the network refused it" } })).toMatchObject({ tone: "bad", text: "The network refused it." });
    expect(say({ state: "checking", canClose: true }).text).toContain("may have been posted or not");
    expect(say({ state: "checking" }, pub({ targets: [], unverifiable: true })).text).toContain("look at @ig on Instagram");
    expect(say({ state: "scheduled" }, pub({ targets: [], connectionMissing: true })).text).toContain("is gone or has another key");
  });
  it("a failure without proof, or a state or code of a newer server, does not break and shows its message", () => {
    expect(say({ state: "checking", error: { code: "unconfirmed", message: "took too long" }, canClose: true })).toEqual({ tone: "doubt", label: "Not sure", text: "The provider says it failed: Took too long. That does not prove that it did not go out. Look at @ig on Instagram." });
    expect(say({ state: "failed", error: { code: "choose_date", message: "the date passed before the upload ended" } })).toMatchObject({ label: "Failed", text: "The date passed before the upload ended." });
    expect(say({ state: "partially_done" as never, error: { code: "new" as never, message: "waits" } })).toEqual({ tone: "doubt", label: "Not sure", text: "The server says something this page does not know (“partially_done”). Reload the page, or look at @ig on Instagram. Waits." });
    expect(say({ state: "partially_done" as never }).text).toContain("look at @ig on Instagram");
  });
  it("a date that has passed is not said to come", () => {
    const text = say({ state: "scheduled" }, pub({ targets: [], when: "2026-12-19T12:00:00Z" })).text;
    expect(text).not.toContain("Goes out");
    expect(text).toContain("has passed");
  });
  it("only https links of that network, without credentials", () => {
    expect(["https://www.instagram.com/p/1/", "http://www.instagram.com/p/1/", "javascript:alert(1)", "https://u:p@www.instagram.com/", "https://instagram.com.evil.example/", "https://www.tiktok.com/@a/video/1", null].map((u) => networkLink("instagram", u))).toEqual(["https://www.instagram.com/p/1/", null, null, null, null, null, null]);
  });
  it("BL-143: who is invited and tagged goes only where the provider takes it, and not at all when there is nobody", () => {
    const networks = provider.networks.map((n) => (n.network === "instagram" ? { ...n, people: [{ id: "collaborators" as const, max: 3 }, { id: "userTags" as const, max: 20 }] } : n));
    const accounts = provider.networks.map((n) => ({ id: n.network, network: n.network, name: n.network, profile: null, status: "connected" as const }));
    const c = { accounts: accounts.map((a) => a.id), texts: {}, titles: {}, options: {}, cover: null, when: null, people: { instagram: { collaborators: ["a1"], userTags: [] }, tiktok: { collaborators: ["a1"] } } };
    const sent = (p: object) => draftOf({ path: "p", piece: "reel", connection: "demo" }, { ...c, ...p }, accounts, { ...provider, profiles: false, networks }).targets.map((t) => [t.account, t.collaborators, t.userTags]);
    expect(sent({}).find(([a]) => a === "instagram")).toEqual(["instagram", ["a1"], undefined]);
    expect(sent({}).filter(([a]) => a !== "instagram").every(([, x, y]) => x === undefined && y === undefined)).toBe(true);
    expect(sent({ people: undefined })[0]!.slice(1)).toEqual([undefined, undefined]);
  });
  it("BL-135: a record not made by this Frameback says nothing as certain", () => {
    const foreign = pub({ foreign: true, targets: [target({ url: null })] });
    expect(publishedVersions([foreign])).toEqual([]);
    expect(targetStatus(foreign, target({}), 0)).toEqual({ tone: "off", label: "Not verified", text: "The record says: published." });
    expect(needsEyes([foreign], foreign)).toBe(false);
    expect(needsEyes([foreign], pub({ foreign: true, targets: [target({ state: "scheduled" })] }))).toBe(true);
    expect(duplicateText({ account: "ig", publication: "pub-1", accountName: "@ig", connection: "demo", state: "published", when: null, url: null, certain: false, foreign: true }, 0)).toBe("Maybe already published, on @ig (a record not made by this Frameback).");
  });
  it("the retry is in one place, and what is settled is not asked about", () => {
    const failed = pub({ targets: [target({ state: "failed" })] });
    const again = pub({ id: "pub-2", retryOf: "pub-1", targets: [target({})] });
    expect(retriedIn([again, failed], failed, "ig")).toBe(again);
    expect(needsEyes([failed], failed)).toBe(true);
    expect(needsEyes([again, failed], failed)).toBe(false);
    expect(inProgress([failed, again])).toBe(false);
    expect(inProgress([pub({ targets: [target({ state: "checking" })] })])).toBe(true);
  });
  it("which version is published and where", () => {
    const v2 = { from: "entregas/reel/x_reel_v02.mp4" } as PublicationView["video"];
    const all = [pub({ id: "c", targets: [target({}), target({ state: "failed", network: "tiktok" })] }), pub({ id: "b", video: v2, targets: [target({ network: "tiktok" })] }), pub({ id: "a", targets: [target({}), target({ network: "youtube", accountName: "Brand" })] })];
    expect(publishedVersions(all).map(publishedText)).toEqual(["v02 is published on TikTok (@ig)", "v01 is published on Instagram (@ig) and YouTube (Brand)"]);
    expect(versionOf("cover_b_v12.jpg")).toBe("v12");
    expect(versionOf("loose.mp4")).toBe("");
  });
});
