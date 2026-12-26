/**
 * "Publish to…" (BL-134, EP-008; PROTOCOL §10.11): the rules behind PublishTo.tsx and PublishStatus.tsx. The server decides
 * what may be published; here is only what to show, the words for it, and the request built from what is on screen. Words that
 * come from a provider are plain text, and its links are used only through `networkLink`. No DOM (publishTo.test.ts).
 */
import type { PackageElement, PiecePackage } from "@core/api";
import {
  PUBLISH_OPTIONS, networkLink,
  type AllowDuplicates, type NetworkCapabilities, type ProjectPublishResponse, type ProviderAccounts, type ProviderView, type PublicationView, type PublishAccount, type PublishCheck,
  type PublishDraft, type PublishDuplicate, type PublishNetwork, type PublishOptions, type PublishOverview, type PublishProblem, type PublishRequest, type ScheduledOfPiece,
} from "@core/publish";
import { isReopened } from "./publishPackage";
import { versionLabel } from "./finalState";
import { peopleToSend, type People } from "./publishPeople";

export type ViewTarget = PublicationView["targets"][number];

const NETWORK_NAMES: Record<string, string> = { instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube" };
export const networkName = (n: string): string => NETWORK_NAMES[n] ?? n;

/** `…_reel_v03.mp4` → "v03"; "" when the name has no version. */
export function versionOf(file: string): string {
  const m = /_v(\d+)\.[^.]+$/.exec(file);
  return m ? versionLabel(Number(m[1])) : "";
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** "Instagram, TikTok and YouTube" */
export const listOf = (xs: string[]): string => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

/** A message of the server or the provider as a sentence. */
export const sentence = (text: string): string => {
  const t = text.trim();
  return t && `${t[0].toUpperCase()}${t.slice(1)}${/[.!?…]$/.test(t) ? "" : "."}`;
};

// ------------------------------------------------------------- what is shown ----

/**
 * `null` = nothing at all: no access (a reviewer gets 403, so `overview` is null), or no connection and nothing published.
 * `canPublish`: the button, only on a final that is not reopened and with a connection this Frameback can use.
 */
export function publishView(overview: PublishOverview | null, data: ProjectPublishResponse | null, video: Pick<PackageElement, "status" | "finalState"> | undefined): { canPublish: boolean } | null {
  if (!overview || !data) return null;
  const canPublish = overview.connections.some((c) => c.available) && video?.status === "final" && !isReopened(video);
  return canPublish || data.publications.length || data.linked.length || (data.unreadable.length && overview.connections.length) ? { canPublish } : null;
}

// --------------------------------------------------------------------- dates ----

export const deviceZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** "Santiago time" */
export function zoneName(tz: string): string {
  if (/^(UTC|GMT|Etc\/(UTC|GMT|UCT|Zulu|Universal))$/i.test(tz)) return "UTC";
  return `${tz.split("/").pop()!.replace(/_/g, " ")} time`;
}

/** "Tomorrow 9:00", "Today 21:30", "Mon 22 Dec 9:00": as the clock of that zone says it. */
export function shortWhen(iso: string, now: number, tz = deviceZone()): string {
  const day = (ms: number) => Date.parse(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms)) / 86_400_000;
  const at = Date.parse(iso);
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "numeric", minute: "2-digit", hourCycle: "h23" }).format(at).replace(/^0(\d:)/, "$1");
  const diff = Math.round(day(at) - day(now));
  const year = (ms: number) => new Intl.DateTimeFormat("en-GB", { timeZone: tz, year: "numeric" }).format(ms);
  const date = diff === 0 ? "Today" : diff === 1 ? "Tomorrow" : diff === -1 ? "Yesterday"
    : new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", ...(year(at) === year(now) ? {} : { year: "numeric" }) }).format(at).replace(/,/g, "");
  return `${date} ${clock}`;
}

/** "Tomorrow 9:00, Santiago time" */
export const whenText = (iso: string, now: number, tz = deviceZone()): string => `${shortWhen(iso, now, tz)}, ${zoneName(tz)}`;

export const isPast = (iso: string, now: number): boolean => Date.parse(iso) <= now;

/** The same inside a sentence: "goes out tomorrow 9:00" */
export const inText = (when: string): string => when.replace(/^(Today|Tomorrow|Yesterday)/, (d) => d.toLowerCase());

/** "Sunday 20 December 2026, GMT-3": the whole date, so "Tomorrow" leaves no doubt. */
export function fullDate(iso: string, tz = deviceZone()): string {
  const at = Date.parse(iso);
  const offset = new Intl.DateTimeFormat("en-GB", { timeZone: tz, timeZoneName: "shortOffset" }).formatToParts(at).find((p) => p.type === "timeZoneName")?.value ?? "";
  return `${new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(at).replace(",", "")}${offset ? `, ${offset}` : ""}`;
}

/** What a `datetime-local` field holds (this device's clock) → ISO, or null while it is empty or not a date. */
export function fromLocalInput(value: string): string | null {
  const at = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/** "about 2 minutes" */
export const waitText = (seconds: number): string => (seconds < 50 ? "less than a minute" : `about ${plural(Math.ceil(seconds / 60), "minute")}`);

// ------------------------------------------------------------------- options ----

type Option = NetworkCapabilities["options"][number];
/** Only a yes of the person will do; it is never filled in. */
export const isConfirm = (o: Option): boolean => o.confirm === true;

const OPTION_LABELS: Record<string, string> = {
  visibility: "Who can watch it",
  comments: "Allow comments",
  duet: "Allow duets",
  stitch: "Allow stitches",
  madeForKids: "Made for kids",
  aiContent: "Made with AI",
  commercial: "Commercial content",
  previewConfirmed: "I checked the video and the text above, and they are what I want to publish",
  consentGiven: "I agree to send this video to the network",
};
export const optionLabel = (id: string): string => (Object.hasOwn(OPTION_LABELS, id) ? OPTION_LABELS[id] : sentence(id.replace(/([A-Z])/g, " $1").toLowerCase()).replace(/\.$/, ""));

const VALUE_LABELS: Record<string, string> = { public: "Everyone", followers: "Followers", friends: "Friends", unlisted: "Anyone with the link", private: "Only me", none: "No", own: "Yes, my own brand", "third-party": "Yes, a paid partnership", true: "Yes", false: "No" };
export const valueLabel = (v: string | boolean): string => VALUE_LABELS[String(v)] ?? String(v);

export function optionChoices(o: Option): (string | boolean)[] {
  const known = (PUBLISH_OPTIONS as Record<string, readonly string[] | null>)[o.id];
  return [...(o.values ?? known ?? [true, false])];
}

// --------------------------------------------------------------- what to send ----

/** The text and the choices are per network: two accounts of one network get the same. */
export interface Compose {
  /** account ids, in the order of the provider's list */
  accounts: string[];
  texts: Partial<Record<PublishNetwork, string>>;
  titles: Partial<Record<PublishNetwork, string>>;
  options: Partial<Record<PublishNetwork, PublishOptions>>;
  /** collaborators and tagged people, where the provider takes them */
  people?: Partial<Record<PublishNetwork, People>>;
  /** an approved image, a second of the video, or null = each network chooses */
  cover: PublishDraft["cover"];
  /** null = now */
  when: string | null;
}

type Block = { id: string; text: string };
/** Blocks of the post text (§10.4) each field starts from, first match wins. */
const TEXT_BLOCKS: Record<PublishNetwork, string[]> = { instagram: ["instagram", "post"], tiktok: ["tiktok", "post"], youtube: ["youtube-description", "youtube", "post"] };
const TITLE_BLOCKS: Partial<Record<PublishNetwork, string[]>> = { youtube: ["youtube-title"] };
const blockFor = (blocks: readonly Block[], ids: string[] | undefined) => ids?.map((id) => blocks.find((b) => b.id === id)).find((b) => b);
export const textBlock = (blocks: readonly Block[], n: PublishNetwork) => blockFor(blocks, TEXT_BLOCKS[n]);
export const titleBlock = (blocks: readonly Block[], n: PublishNetwork) => blockFor(blocks, TITLE_BLOCKS[n]);

const COVERS = ["cover-9x16", "cover-4x5", "thumb-16x9"] as const;
/** Covers and thumbnails approved as final: the only images that can be sent. */
export const finalCovers = (pkg: Pick<PiecePackage, "elements">) =>
  pkg.elements.flatMap((e) => ((COVERS as readonly string[]).includes(e.key) && e.status === "final" && e.file ? [{ artifact: e.key as (typeof COVERS)[number], file: e.file, version: versionOf(e.approved?.from ?? "") }] : []));

/** What the screen opens with: the accounts of last time that can still be used, the texts of the piece and its approved cover. */
export function startCompose(pkg: Pick<PiecePackage, "elements">, remembered: string[], usable: PublishAccount[]): Compose {
  const blocks = pkg.elements.find((e) => e.key === "post")?.blocks ?? [];
  const covers = finalCovers(pkg);
  const fits = pkg.elements.find((e) => e.key === "video")?.cover?.artifact;
  const cover = fits ? covers.find((c) => c.artifact === fits) : covers[0];
  const c: Compose = { accounts: usable.filter((a) => a.status === "connected" && remembered.includes(a.id)).map((a) => a.id), texts: {}, titles: {}, options: {}, cover: cover ? { kind: "image", artifact: cover.artifact } : null, when: null };
  for (const n of Object.keys(TEXT_BLOCKS) as PublishNetwork[]) {
    c.texts[n] = textBlock(blocks, n)?.text ?? "";
    c.titles[n] = titleBlock(blocks, n)?.text ?? "";
  }
  return c;
}

/** Accounts of the profile the project publishes with. */
export const accountsOf = (accounts: ProviderAccounts, provider: ProviderView, profile: string | null): PublishAccount[] => accounts.accounts.filter((a) => !provider.profiles || a.profile === profile);

export const networksOf = (compose: Compose, accounts: PublishAccount[]): PublishNetwork[] => [...new Set(accounts.filter((a) => compose.accounts.includes(a.id)).map((a) => a.network))];

/** Kinds of cover that at least one of the chosen networks takes. */
export const coverKinds = (provider: ProviderView, networks: PublishNetwork[]): Set<"image" | "frame"> => new Set(provider.networks.filter((n) => networks.includes(n.network)).flatMap((n) => n.cover));

/** The cover that goes: the chosen one, unless no chosen network takes it. */
export const coverToSend = (compose: Compose, kinds: Set<"image" | "frame">): Compose["cover"] => (compose.cover && kinds.has(compose.cover.kind) ? compose.cover : null);

/** Exactly what is on screen, for `validate`. What the person left unanswered is left out, never filled in. */
export function draftOf(where: { path: string; piece: string; connection: string }, compose: Compose, accounts: PublishAccount[], provider: ProviderView): PublishDraft {
  const chosen = accounts.filter((a) => compose.accounts.includes(a.id));
  return {
    ...where,
    cover: coverToSend(compose, coverKinds(provider, networksOf(compose, accounts))),
    when: compose.when,
    targets: chosen.map((a) => {
      const caps = provider.networks.find((n) => n.network === a.network);
      return { account: a.id, text: compose.texts[a.network] ?? "", ...(caps && caps.titleMax !== null ? { title: compose.titles[a.network] ?? "" } : {}), options: { ...compose.options[a.network] }, ...peopleToSend(compose.people?.[a.network], caps?.people) };
    }),
  };
}

/** Choosing a value; undefined takes the answer back. */
export function withOption(c: Compose, network: PublishNetwork, id: string, value: string | boolean | undefined): Compose {
  const { [id]: _old, ...rest } = c.options[network] ?? {};
  return { ...c, options: { ...c.options, [network]: value === undefined ? rest : { ...rest, [id]: value } } };
}

/** The person confirmed what they saw: once the text or the cover changes, the confirmation is theirs to give again. */
export function unconfirm(c: Compose, provider: ProviderView, network?: PublishNetwork): Compose {
  return provider.networks.filter((n) => !network || n.network === network).reduce((out, n) => n.options.filter(isConfirm).reduce((o, x) => withOption(o, n.network, x.id, undefined), out), c);
}

// ------------------------------------------- the final changes with it open ----

type Elements = Pick<PiecePackage, "elements">;
const elementOf = (pkg: Elements, key: PackageElement["key"]) => pkg.elements.find((e) => e.key === key);

/** Elements whose final, or whose text, is not the one of `before`: by its fingerprint, or by its approval when it has none. */
export function changedFinals(before: Elements, after: Elements): PackageElement["key"][] {
  const identity = (e: PackageElement | undefined) => (e?.status === "final" ? e.file?.sha256 ?? e.approved?.at ?? e.file?.path : null) ?? null;
  const words = (e: PackageElement | undefined) => JSON.stringify(e?.blocks?.map((b) => [b.id, b.text]) ?? []);
  return (["video", ...COVERS, "post"] as const).filter((k) => {
    const [a, b] = [elementOf(before, k), elementOf(after, k)];
    if (k === "post") return words(a) !== words(b) || a?.status !== b?.status;
    const [x, y] = [a, b].map((e) => e?.file?.sha256);
    return x && y && a?.status === b?.status ? x !== y : (identity(a) !== identity(b));
  });
}

/** What was chosen, over another final: no confirmation holds, a text nobody touched takes the new one, a cover that is no longer approved goes. */
export function onNewFinal(c: Compose, before: Elements, after: Elements, provider: ProviderView): Compose {
  const [old, now] = [startCompose(before, [], []), startCompose(after, [], [])];
  const take = (mine: Compose["texts"], was: Compose["texts"], is: Compose["texts"]): Compose["texts"] =>
    Object.fromEntries(Object.entries(mine).map(([n, v]) => [n, v === was[n as PublishNetwork] ? is[n as PublishNetwork] : v]));
  const { cover } = c;
  const gone = cover?.kind === "image" && !finalCovers(after).some((x) => x.artifact === cover.artifact);
  return unconfirm({ ...c, cover: gone ? null : cover, texts: take(c.texts, old.texts, now.texts), titles: take(c.titles, old.titles, now.titles) }, provider);
}

/** "The final changed while this was open: the video is now v02. …" */
export function changedText(after: Elements, changed: PackageElement["key"][]): string {
  const say = (k: PackageElement["key"], what: string) => {
    const e = elementOf(after, k);
    if (k === "post") return "the text is another one (what you wrote here stays)";
    return e?.status === "final" ? `the ${what} is now ${versionOf(e.approved?.from ?? "") || "another one"}` : `the ${what} is not approved any more`;
  };
  return `This piece changed while this was open: ${listOf(changed.map((k) => say(k, k === "video" ? "video" : "cover")))}. Look at it and review again.`;
}

/** Why the text that goes out is not the approved one; null when it is. */
export function textNotFinal(pkg: Elements, c: Compose, networks: PublishNetwork[]): string | null {
  const post = elementOf(pkg, "post");
  if (!post?.file || post.postError) return "The text is not approved as final: it was written here.";
  const blocks = post.blocks ?? [];
  if (networks.some((n) => (c.texts[n] ?? "") !== (textBlock(blocks, n)?.text ?? "") || (c.titles[n] ?? "") !== (titleBlock(blocks, n)?.text ?? ""))) return "The text has changes made here, not approved as final.";
  return post.status === "final" ? null : `The text${post.version != null ? ` (${versionLabel(post.version)})` : ""} is not approved as final.`;
}

/** Long enough for the second press of a double one. */
const PRESS_AFTER_MS = 600;
/** Says whether a press on a button that publishes was meant for it: it must have been in reach for a moment. See PublishButton. */
export function createPressGuard(now: () => number = Date.now) {
  let since: number | null = null;
  return {
    reachable: (yes: boolean) => { since = yes ? since ?? now() : null; },
    allows: () => since !== null && now() - since >= PRESS_AFTER_MS,
  };
}

export type Attempt = Omit<PublishRequest, "requestId" | "confirm">;

/** What the OK sends: the draft that was checked, with the fingerprints the summary showed and the duplicates accepted one by one. */
export function attemptOf(draft: PublishDraft, check: PublishCheck, allowDuplicates: AllowDuplicates): Attempt {
  const cover = draft.cover?.kind === "image" && check.cover?.kind === "image" ? { ...draft.cover, sha256: check.cover.sha256 } : draft.cover;
  return { ...draft, cover, sha256: check.video.sha256, allowDuplicates };
}

/** `crypto.randomUUID` does not exist over plain http on another device; this does. */
export const newRequestId = (): string => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

// ------------------------------------------------------------------ problems ----

/** The server names an option by its id: say it with the words on screen. A code nobody here knows is shown as it came. */
export const problemText = (p: Pick<PublishProblem, "message">): string => sentence(p.message.replace(/'([A-Za-z]{1,40})'/g, (all, id: string) => (Object.hasOwn(OPTION_LABELS, id) ? `“${OPTION_LABELS[id]}”` : all)));

/** Those of one network, each text once; an id that is in two networks (`ambiguous_account`) is said in both. `network` null: the whole publication, and what fits no account here. */
export function problemsFor(problems: PublishProblem[], accounts: PublishAccount[], network: PublishNetwork | null): PublishProblem[] {
  const mine = problems.filter((p) => {
    const of = accounts.filter((a) => a.id === p.account).map((a) => a.network);
    return network === null ? !of.length : of.includes(network);
  });
  return mine.filter((p, i) => mine.findIndex((x) => x.message === p.message) === i);
}

/** Problems that an error answer carries (422 `problems`). */
export const problemsIn = (body: Record<string, unknown> | null | undefined): PublishProblem[] =>
  (Array.isArray(body?.problems) ? (body.problems as PublishProblem[]) : []).filter((p) => p && typeof p.message === "string");

// ---------------------------------------------------------------- duplicates ----

/** Likewise for the duplicates of a 409 `already_published`. */
export const duplicatesIn = (body: Record<string, unknown> | null | undefined): PublishDuplicate[] =>
  (Array.isArray(body?.duplicates) ? (body.duplicates as PublishDuplicate[]) : []).filter((d) => d && typeof d.account === "string" && typeof d.publication === "string");

export const duplicateKey = (d: { account: string; publication: string }): string => `${d.account} ${d.publication}`;

/** Only what was ticked, and only what is still listed. */
export const acceptedOf = (duplicates: PublishDuplicate[], accepted: ReadonlySet<string>): AllowDuplicates =>
  duplicates.filter((d) => accepted.has(duplicateKey(d))).map(({ account, publication }) => ({ account, publication }));

/** "Published on @brand, yesterday 9:00" */
export function duplicateText(d: PublishDuplicate, now: number): string {
  if (d.linked) return `A post of this piece made outside Frameback is already on ${d.accountName}${d.when ? ` (${inText(shortWhen(d.when, now))})` : ""}; it may be this same video.`;
  const what = d.state === "published" ? "published" : d.state === "scheduled" ? `scheduled${d.when ? ` for ${inText(whenText(d.when, now))}` : ""}` : d.state === "checking" ? "in doubt: it may have gone out" : "on its way";
  return `${d.certain ? "Already" : "Maybe already"} ${what}, on ${d.accountName}${d.foreign ? " (a record not made by this Frameback)" : d.certain ? "" : ` (connection ${d.connection}; it may be another account)`}.`;
}

// -------------------------------------------------------------------- status ----

export type StatusTone = "busy" | "ok" | "bad" | "doubt" | "off";
export interface TargetStatus { tone: StatusTone; label: string; text: string | null }

/** One network of a publication, in plain words. */
export function targetStatus(p: Pick<PublicationView, "when" | "connection" | "connectionMissing" | "unverifiable" | "foreign">, t: Pick<ViewTarget, "state" | "error" | "network" | "accountName" | "canClose">, now: number): TargetStatus {
  const net = networkName(t.network);
  if (p.foreign) return { tone: "off", label: "Not verified", text: `The record says: ${t.state === "checking" ? "in doubt" : t.state}.` };
  const lost = p.connectionMissing ? ` The connection “${p.connection}” it was sent with is gone or has another key, so Frameback cannot ask: look at ${net}.` : "";
  switch (t.state) {
    case "sending": return { tone: "busy", label: "Uploading", text: "You can leave this page. Keep Frameback running on the computer until it ends." };
    case "scheduled": return { tone: "busy", label: "Scheduled", text: `${!p.when ? "" : isPast(p.when, now) ? `Its date, ${inText(whenText(p.when, now))}, has passed, and the provider has not said yet that it went out.` : `Goes out ${inText(whenText(p.when, now))}.`}${lost}`.trim() || null };
    case "publishing": return { tone: "busy", label: "Publishing", text: `${net} is processing it.${lost}` };
    case "published": return { tone: "ok", label: "Published", text: null };
    case "cancelled": return { tone: "off", label: "Cancelled", text: "It will not go out." };
    case "failed":
      if ((t.error?.code as string) === "closed_by_owner") return { tone: "bad", label: "Not posted", text: "You checked, and it was not there." };
      return { tone: "bad", label: "Failed", text: t.error ? sentence(t.error.message) : "The network refused it." };
    case "checking": {
      const why = t.error ? `The provider says it failed: ${sentence(t.error.message)} That does not prove that it did not go out.` : "Frameback lost the answer, so it may have been posted or not.";
      const next = p.connectionMissing ? lost : p.unverifiable || t.error ? `${t.error ? "" : " The provider cannot tell either:"} ${t.error ? "L" : "l"}ook at ${t.accountName} on ${net}.` : " It keeps asking the provider, and never sends it again by itself.";
      return { tone: "doubt", label: "Not sure", text: `${why}${next}${t.canClose ? "" : " You can settle it here once no server can still be sending it."}` };
    }
    default: return { tone: "doubt", label: "Not sure", text: `The server says something this page does not know (“${String(t.state)}”). Reload the page, or look at ${t.accountName} on ${net}.${t.error ? ` ${sentence((t.error as { message: string }).message)}` : ""}` }; // a newer server
  }
}

/** The publication that sent this failed network again, if any: then the retry is there, not here. */
export const retriedIn = (all: PublicationView[], p: PublicationView, account: string): PublicationView | undefined => all.find((x) => x.retryOf === p.id && x.targets.some((t) => t.account === account));

const going = (t: ViewTarget) => t.state !== "published" && t.state !== "failed" && t.state !== "cancelled";
/** Something of these is not settled: worth asking for while the page is in sight. */
export const inProgress = (publications: PublicationView[]): boolean => publications.some((p) => p.targets.some((t) => going(t) || (t.state === "published" && !t.url)));

/** Something of it may still go out. */
export const stillWaiting = (p: PublicationView): boolean => p.targets.some(going);

/** A publication that needs to be in sight: in progress, or with a failure nobody sent again. */
export const needsEyes = (all: PublicationView[], p: PublicationView): boolean => p.targets.some((t) => going(t) || (t.state === "failed" && !p.foreign && !retriedIn(all, p, t.account)));

export interface PublishedAt { version: string; places: { network: PublishNetwork; accountName: string; url: string | null }[] }

/** What is out there for certain, newest version first, each account once per version. A reopened or newer final changes nothing of it. */
export function publishedVersions(publications: PublicationView[]): PublishedAt[] {
  const out: PublishedAt[] = [];
  for (const p of publications) for (const t of p.targets) {
    if (p.foreign || t.state !== "published") continue;
    const version = versionOf(p.video.from) || "A version";
    let v = out.find((x) => x.version === version);
    if (!v) out.push((v = { version, places: [] }));
    if (!v.places.some((x) => x.network === t.network && x.accountName === t.accountName)) v.places.push({ network: t.network, accountName: t.accountName, url: networkLink(t.network, t.url) });
  }
  return out.sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }));
}

/** "v02 is published on Instagram (@brand) and TikTok (@brand)" */
export const publishedText = (v: PublishedAt): string => `${v.version} is published on ${listOf(v.places.map((x) => `${networkName(x.network)} (${x.accountName})`))}`;

/** After reopening a final: is there something to tell? */
export const hasScheduled = (s: ScheduledOfPiece | undefined): s is ScheduledOfPiece => !!s && (s.publications.length > 0 || !s.complete);
