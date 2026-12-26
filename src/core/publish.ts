/**
 * Publishing an approved final to social networks (EP-008, BL-132; PROTOCOL §10.11): the neutral contract shared by the
 * provider adapters, the server and the web UI. No provider name, field or limit lives here. No Node dependencies.
 */
import { z } from "zod";

export const PUBLISH_NETWORKS = ["instagram", "tiktok", "youtube"] as const;
export type PublishNetwork = (typeof PUBLISH_NETWORKS)[number];

/** Every option a network may have, described by Frameback; an adapter translates them. `null` = yes / no. */
export const PUBLISH_OPTIONS = {
  visibility: ["public", "followers", "friends", "unlisted", "private"],
  comments: null,
  duet: null,
  stitch: null,
  madeForKids: null,
  aiContent: null,
  commercial: ["none", "own", "third-party"],
  /** the person saw exactly what goes out / agrees to send it to the network. Never filled in for them */
  previewConfirmed: null,
  consentGiven: null,
} as const satisfies Record<string, readonly string[] | null>;
export type PublishOptionId = keyof typeof PUBLISH_OPTIONS;
export type PublishOptions = Record<string, string | boolean>;

/** People a publication may name, each with its own list: invited to share the post, or tagged in it. */
export const PEOPLE_FIELDS = ["collaborators", "userTags"] as const;
export type PeopleField = (typeof PEOPLE_FIELDS)[number];

/** A user as it is sent and kept: lower case, without @. The shape is Instagram's, the only network with people so far. */
export const USERNAME = /^(?!\.)(?!.*\.\.)(?!.*\.$)[a-z0-9._]{1,30}$/;

/** What a provider can do on one network. */
export interface NetworkCapabilities {
  network: PublishNetwork;
  schedule: boolean;
  cover: ("image" | "frame")[];
  /** characters (code points); null = the network has no title */
  titleMax: number | null;
  textMax: number;
  /** seconds; null = no known limit */
  maxDuration: number | null;
  maxBytes: number | null;
  /** `values` narrows the choices of PUBLISH_OPTIONS; `required` = the owner must choose, there is no default;
   *  `confirm` = only a yes of the person will do */
  options: { id: PublishOptionId; required: boolean; values?: string[]; confirm?: boolean }[];
  /** who may be named and how many at most; absent = nobody */
  people?: { id: PeopleField; max: number }[];
}

export interface ProviderCapabilities {
  networks: NetworkCapabilities[];
  /** accounts are grouped in profiles (one per brand) and the project must choose one */
  profiles: boolean;
  /** the uploaded file ends up at a public address of the provider: the confirmation says so */
  publicUpload: boolean;
}

/** Capabilities as the UI sees them: the optional operations are derived from what the adapter implements. */
export interface ProviderView extends ProviderCapabilities {
  id: string;
  label: string;
  /** checks before sending; without it only Frameback's own rules apply */
  validate: boolean;
  cancel: boolean;
  /** retries one network in place; without it Frameback sends a new publication for that network only */
  retry: boolean;
  /** can be asked whether an unanswered publication arrived; without it `checking` cannot be settled by Frameback */
  find: boolean;
  /** tells how a published post is doing (views, likes…) */
  metrics: boolean;
  /** lists the latest posts of a profile, also those not made by Frameback, to link one to a piece */
  recentPosts: boolean;
}

export interface ConnectionView {
  name: string;
  provider: string;
  source: "file" | "env";
  /** false: this Frameback has no adapter for the provider */
  available: boolean;
}

/** GET /api/publish */
export interface PublishOverview {
  connections: ConnectionView[];
  /** providers of those connections only */
  providers: ProviderView[];
}

/** Opaque ids of a provider, base64 included. No `.` or `..`, alone or between `/`: they would change the path of a request. */
export const REF_PATTERN = /^(?!(?:.*\/)?\.+(?:\/|$))[A-Za-z0-9._:+/=-]{1,200}$/;
const Ref = z.string().regex(REF_PATTERN);

export const ProviderAccounts = z.object({
  profiles: z.array(z.object({ id: Ref, name: z.string().max(200) })).max(500),
  accounts: z.array(z.object({
    id: Ref,
    network: z.enum(PUBLISH_NETWORKS),
    name: z.string().max(200),
    profile: Ref.nullable(),
    /** `reconnect`: the owner must sign in again at the provider */
    status: z.enum(["connected", "reconnect"]),
  })).max(500),
});
export type ProviderAccounts = z.infer<typeof ProviderAccounts>;
export type PublishAccount = ProviderAccounts["accounts"][number];

/**
 * - `sending`: being uploaded right now by the server that answers (never on disk)
 * - `checking`: the intent was saved and the answer is not known: it may or may not be published
 */
export const TARGET_STATES = ["checking", "scheduled", "publishing", "published", "failed", "cancelled"] as const;
export type TargetState = (typeof TARGET_STATES)[number];

/**
 * All of them certain. `rejected` the provider or the network said no · `reconnect` the account must be connected again · `not_sent` nothing
 * arrived at the provider · `file_changed` the file was not the approved one, and the adapter is certain it stopped in time ·
 * `choose_date` the date passed before the publication was created
 */
export const TARGET_ERRORS = ["rejected", "reconnect", "not_sent", "file_changed", "choose_date"] as const;
/** `unconfirmed`: the provider says it failed, with a reason that does not prove that it did not go out. Only with `checking` */
const TargetError = z.object({ code: z.enum([...TARGET_ERRORS, "unconfirmed"]), message: z.string().max(500) });

const HttpsUrl = z.string().max(2048).refine((v) => {
  try {
    const u = new URL(v);
    return u.protocol === "https:" && !u.username && !u.password;
  } catch {
    return false;
  }
}, "must be an https URL");

const Username = z.string().regex(USERNAME, "must be a user, in lower case and without @");
/** Invited, and taken out by the network: the post is published without them. */
const DroppedCollaborators = z.array(z.object({ username: Username, reason: z.string().max(400) })).max(20);

/** Answer of publish, find, status, cancel and retry. An account left out keeps the state it had. */
export const ProviderResult = z.object({
  ref: Ref,
  targets: z.array(z.object({
    account: Ref,
    /** when given, the result only counts for that network of the account */
    network: z.enum(PUBLISH_NETWORKS).optional(),
    /** `failed` only with proof that it did not go out; a failure without it is `checking`, with the reason in `error` */
    state: z.enum(["checking", "scheduled", "publishing", "published", "failed", "cancelled"]),
    url: HttpsUrl.nullish(),
    error: TargetError.nullish(),
    /** with `published`; left out = the provider does not say */
    droppedCollaborators: DroppedCollaborators.optional(),
  }).refine((t) => t.state !== "failed" || t.error?.code !== "unconfirmed", "a failure without proof is `checking`")).max(50),
});
export type ProviderResult = z.infer<typeof ProviderResult>;

export const PublishProblem = z.object({
  /** null = the whole publication */
  account: Ref.nullable(),
  code: z.string().regex(/^[a-z_]{1,40}$/),
  message: z.string().max(500),
  /** false = a warning: the owner may publish anyway */
  blocking: z.boolean(),
});
export type PublishProblem = z.infer<typeof PublishProblem>;

/** Where the posts of each network live. CONFIRM with a real account; another address is not kept nor shown. */
const LINK_HOSTS: Record<PublishNetwork, readonly string[]> = { instagram: ["instagram.com"], tiktok: ["tiktok.com"], youtube: ["youtube.com", "youtu.be"] };

/** A link to a post of `network`, or null when it is not https of that network. For every link stored, read or shown. */
export function networkLink(network: PublishNetwork, link: string | null | undefined): string | null {
  if (!link || link.length > 2048 || !URL.canParse(link)) return null;
  const url = new URL(link);
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  return LINK_HOSTS[network]?.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`)) ? url.href : null;
}

/** Places of Instagram that are not a profile. */
const NOT_A_PROFILE = new Set(["p", "reel", "reels", "tv", "stories", "explore", "accounts", "direct", "about"]);

/** The user in what a person wrote: `@user`, `user` or the link of the profile in `network`. null when it is none of them. */
export function userIn(network: PublishNetwork, written: string): string | null {
  const text = written.trim();
  const hosts = LINK_HOSTS[network];
  let user = text;
  if (text.includes("/") || hosts.some((h) => text.toLowerCase().replace(/^www\./, "") === h)) {
    const link = /^https?:\/\//i.test(text) ? text : `https://${text}`;
    if (!URL.canParse(link)) return null;
    const url = new URL(link);
    const [first, ...more] = url.pathname.split("/").filter(Boolean);
    if (!hosts.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`)) || !first || more.length || NOT_A_PROFILE.has(first.toLowerCase())) return null;
    user = first;
  }
  user = user.replace(/^@+/, "").toLowerCase();
  return USERNAME.test(user) ? user : null;
}

/** A count from outside: a whole number, zero or more. Anything else is "not available" (null), never 0. */
const Count = z.number().int().nonnegative().nullable().catch(null);

/** How a post is doing on one network. null = the network or the provider does not give it. */
export const PostNumbers = z.object({
  views: Count,
  likes: Count,
  comments: Count,
  shares: Count,
  saves: Count,
  /** seconds */
  averageWatch: z.number().nonnegative().max(86_400).nullable().catch(null),
});
export type PostNumbers = z.infer<typeof PostNumbers>;

/** A date from outside as `toISOString` writes it, or null. */
const AnyDate = z.string().max(64).nullable().catch(null).transform((v) => {
  const at = v ? Date.parse(v) : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
});

/** Answer of `metrics`: one entry per network of each post. */
export const PostMetrics = z.object({
  posts: z.array(z.object({
    ref: Ref,
    account: Ref,
    network: z.enum(PUBLISH_NETWORKS),
    /** `pending`: the provider has not collected them yet · `unavailable`: it does not get them for this post */
    status: z.enum(["ready", "pending", "unavailable"]),
    /** when the provider read them from the network */
    at: AnyDate,
    /** when it went out on that network */
    publishedAt: AnyDate,
    numbers: PostNumbers,
  })).max(2000),
});
export type PostMetrics = z.infer<typeof PostMetrics>;

/** Answer of `samples`: what the provider kept of one post, one entry per network, each time it read its numbers. */
export const PostSamples = z.object({
  networks: z.array(z.object({
    account: Ref,
    network: z.enum(PUBLISH_NETWORKS),
    samples: z.array(z.object({ at: AnyDate, numbers: PostNumbers })).max(5000),
  })).max(50),
});
export type PostSamples = z.infer<typeof PostSamples>;

/** Answer of `recentPosts`, newest first; past a hundred the rest is left out. `text`: how it starts, to recognise it. */
export const RecentPosts = z.object({
  posts: z.array(z.unknown()).transform((list) => list.slice(0, 100)).pipe(z.array(z.object({
    ref: Ref,
    publishedAt: AnyDate,
    text: z.string().max(200),
    targets: z.array(z.object({ account: Ref, network: z.enum(PUBLISH_NETWORKS), url: z.string().max(2048).nullable() }).transform((t) => ({ ...t, url: networkLink(t.network, t.url) }))).min(1).max(50),
  }))),
});
export type RecentPosts = z.infer<typeof RecentPosts>;

/** BL-157: answer of `postFile`, the name and the bytes of the video of a post; null = the provider does not say both. */
export const PostFile = z.object({ name: z.string().min(1).max(1024), size: z.number().int().positive() }).nullable();
export type PostFile = z.infer<typeof PostFile>;

const Sha = z.string().regex(/^[0-9a-f]{64}$/);
const PATH = z.string().min(1).max(4096);
export const CONNECTION_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ConnectionName = z.string().regex(CONNECTION_NAME, "must be lower case letters, digits and '-', at most 40");
// plain text: TAB, LF and CR are the only control characters
// eslint-disable-next-line no-control-regex
const Text = z.string().max(20_000).refine((v) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(v), "must not contain control characters");

export const PublishCover = z.discriminatedUnion("kind", [
  /** the approved final of that artifact */
  z.object({ kind: z.literal("image"), artifact: z.enum(["cover-9x16", "cover-4x5", "thumb-16x9"]), sha256: Sha.optional() }).strict(),
  z.object({ kind: z.literal("frame"), at: z.number().min(0).max(86_400) }).strict(),
]);

const DraftTarget = z.object({
  account: Ref,
  text: Text,
  title: Text.optional(),
  options: z.record(z.string().max(40), z.union([z.boolean(), z.string().max(40)])).default({}),
  // optional and never filled in: a record or a request from before BL-143 stays as it was
  collaborators: z.array(Username).max(50).optional(),
  userTags: z.array(Username).max(50).optional(),
}).strict();

export const PUBLICATION_ID = /^pub-[0-9a-f]{24}$/;
const PublicationId = z.string().regex(PUBLICATION_ID);

export const LINKED_POST_ID = /^lnk-[0-9a-f]{24}$/;

/**
 * "Publish this file there again": for each account, the very publication the person was shown and accepts repeating. Naming
 * it is what keeps a second click out: the publication that the first one made is not in the list.
 */
export const AllowDuplicates = z.array(z.object({ account: Ref, /** or a linked post */ publication: z.union([PublicationId, z.string().regex(LINKED_POST_ID)]) }).strict()).max(500);
export type AllowDuplicates = z.infer<typeof AllowDuplicates>;

/** POST /api/project/publish/validate */
export const PublishDraft = z.object({
  path: PATH,
  piece: z.string().min(1).max(80),
  connection: ConnectionName,
  cover: PublishCover.nullable().default(null),
  /** null = now */
  when: z.iso.datetime({ offset: true }).nullable().default(null),
  targets: z.array(DraftTarget).min(1).max(20),
}).strict();
export type PublishDraft = z.infer<typeof PublishDraft>;

/**
 * POST /api/project/publish. `sha256` (and the cover's) is what the confirmation showed; `requestId` is made by the client
 * once per confirmation: sending it again returns the same publication instead of a second one.
 */
export const PublishRequest = PublishDraft.extend({
  sha256: Sha,
  requestId: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  confirm: z.literal(true),
  allowDuplicates: AllowDuplicates.default([]),
}).strict();
export type PublishRequest = z.infer<typeof PublishRequest>;

/** Which connection it really is: the name may be reused with another key. Random, never derived from the key. */
export const CONNECTION_ID = /^con-[0-9a-f]{24}$/;
const ConnectionId = z.string().regex(CONNECTION_ID);

/** `.frameback/publish.json` — what the project remembers. Never a key. */
export const PublishSettings = z.object({
  connection: ConnectionName,
  connectionId: ConnectionId,
  profile: Ref.nullable(),
  accounts: z.array(Ref).max(20),
});
export type PublishSettings = z.infer<typeof PublishSettings>;

/** PUT /api/project/publish/settings. Another connection or profile than the saved one needs `confirmChange`. */
export const PublishSettingsRequest = PublishSettings.omit({ connectionId: true }).extend({ path: PATH, confirmChange: z.boolean().optional() }).strict();

/** As `toISOString` writes it, which is how every date of a record is written; anything else would not be read the same everywhere. */
export const SavedDate = z.string().refine((v) => {
  const at = new Date(v);
  return Number.isFinite(at.getTime()) && at.toISOString() === v;
}, "must be a date");

const MediaRecord = z.object({ file: z.string().max(4096), sha256: Sha, size: z.number() });

/** `.frameback/publications/<id>.json` — one per publication, saved before anything is sent. The file also has its `signature`. */
export const Publication = z.object({
  schemaVersion: z.literal(1),
  id: PublicationId,
  requestId: z.string(),
  createdAt: SavedDate,
  updatedAt: SavedDate,
  by: z.enum(["local", "owner"]),
  piece: z.string(),
  connection: ConnectionName,
  connectionId: ConnectionId,
  provider: z.string(),
  /** `from`: the approved version */
  video: MediaRecord.extend({ from: z.string(), approvedAt: z.string() }),
  cover: z.union([MediaRecord.extend({ kind: z.literal("image"), artifact: z.string() }), z.object({ kind: z.literal("frame"), at: z.number() })]).nullable(),
  when: SavedDate.nullable(),
  /** what makes the provider treat a repeated send as the same one */
  idempotencyKey: z.string(),
  /** the provider's id of the publication; null until it answers */
  ref: Ref.nullable(),
  /** changes on every write */
  rev: z.number().int(),
  /** the server process sending it (a random id per process), since when and until when it may be; null = nobody is */
  sender: z.object({ id: z.string(), at: SavedDate, until: SavedDate }).nullable(),
  /** first time the provider answered that what is being checked is not there (or failed); believed the second time */
  missingSince: SavedDate.nullable(),
  /** this one sends again the failed network of another publication */
  retryOf: z.string().nullable(),
  /** the publications of the same file that the person accepted repeating */
  allowDuplicates: AllowDuplicates.default([]),
  targets: z.array(DraftTarget.extend({
    network: z.enum(PUBLISH_NETWORKS),
    /** visible name of the account when it was published */
    accountName: z.string(),
    state: z.enum(TARGET_STATES),
    /** times it was sent from this record: tells an answer about an earlier send from one about the last */
    sends: z.number().int().min(1).default(1),
    url: z.string().nullable(),
    error: TargetError.extend({ code: z.enum([...TARGET_ERRORS, "unconfirmed", "closed_by_owner"]) }).nullable(),
    droppedCollaborators: DroppedCollaborators.optional(),
    /** since when the provider says it failed without proof; null = it does not */
    unconfirmedSince: SavedDate.nullable().default(null),
    /** the owner looked at the network and said it had not gone out; kept even if the provider says otherwise later */
    closedByOwner: z.object({ at: SavedDate, by: z.enum(["local", "owner"]) }).nullable().default(null),
  }).transform((t) => ({ ...t, url: networkLink(t.network, t.url) }))).min(1),
});
export type Publication = z.infer<typeof Publication>;
export type PublicationTarget = Publication["targets"][number];

export interface PublicationView extends Omit<Publication, "targets" | "sender" | "idempotencyKey" | "rev" | "missingSince"> {
  targets: (Omit<PublicationTarget, "state" | "sends"> & { state: TargetState | "sending"; canRetry: boolean; /** in doubt, and nobody can be sending it: the owner may say it did not go out */ canClose: boolean })[];
  canCancel: boolean;
  /**
   * Not made by this Frameback for this project (another computer, a project that was moved or copied, or a forged record): it
   * cannot be checked nor changed here. Without links, errors, `requestId` nor `retryOf`.
   */
  foreign: boolean;
  /** the connection is gone, was made again with another key, cannot be read or has no adapter: what is in progress cannot be checked */
  connectionMissing: boolean;
  /** `checking` and the provider cannot be asked: look at the network itself */
  unverifiable: boolean;
  /** why the last refresh could not ask the provider */
  refreshError?: { code: string; message: string };
  /** its date passed and this server is finding out whether it went out (`Publisher.confirmDue`). `asking`: a question is on its way now */
  confirming?: { since: string; asking: boolean };
}

/**
 * `.frameback/publication-links/<id>.json` — a post that was not made by Frameback (straight at the provider) and that the
 * owner says is of this piece. Signed like a publication, but as another kind of record: it only serves to look at it and to
 * warn before publishing that piece on the same account. Everything but the piece comes from the provider.
 */
export const LinkedPost = z.object({
  schemaVersion: z.literal(1),
  id: z.string().regex(LINKED_POST_ID),
  createdAt: SavedDate,
  by: z.enum(["local", "owner"]),
  piece: z.string().min(1).max(80),
  connection: ConnectionName,
  connectionId: ConnectionId,
  provider: z.string(),
  ref: Ref,
  publishedAt: SavedDate.nullable(),
  targets: z.array(z.object({ account: Ref, accountName: z.string().max(200), network: z.enum(PUBLISH_NETWORKS), url: z.string().nullable() }).transform((t) => ({ ...t, url: networkLink(t.network, t.url) }))).min(1).max(50),
});
export type LinkedPost = z.infer<typeof LinkedPost>;

/** `foreign`: as in a publication; without links, and nothing is asked about it. It can be removed. */
export interface LinkedPostView extends LinkedPost {
  foreign: boolean;
}

/** GET /api/project/publish/posts: what can be linked, without what this project already has. */
export interface LinkablePosts {
  connection: string;
  posts: (Omit<RecentPosts["posts"][number], "targets"> & { targets: LinkedPost["targets"] })[];
}

/** One network of something published, and how it is doing. */
export interface PublishedMetrics {
  /** id of the publication or of the linked post */
  publication: string;
  piece: string;
  account: string;
  network: PublishNetwork;
  status: PostMetrics["posts"][number]["status"];
  /** date of the numbers; null = not known */
  at: string | null;
  /** when it went out; null = not known */
  publishedAt: string | null;
  numbers: PostNumbers;
}

/** The same out of what the server already knows, for a view of many projects. `numbers: null` = published, and not asked about yet. */
export interface CachedMetrics extends Omit<PublishedMetrics, "numbers" | "status"> {
  /** where it is: tells the same post followed twice */
  url: string | null;
  project: string;
  accountName: string;
  status: PublishedMetrics["status"];
  numbers: PostNumbers | null;
}

/** POST /api/project/publish/metrics: the whole project in one question. Never saved in the project. */
export interface ProjectMetrics {
  path: string;
  posts: PublishedMetrics[];
  /** last time the provider answered about all of them; null = not yet */
  checkedAt: string | null;
  /** why the last question failed; `posts` has what was known */
  error: { code: string; message: string } | null;
}

/** GET /api/project/publish and POST …/refresh */
export interface ProjectPublishResponse {
  path: string;
  /** `available: false`: that connection is gone or was made again; the owner must choose */
  settings: (PublishSettings & { available: boolean }) | null;
  /** newest first */
  publications: PublicationView[];
  /** posts made elsewhere that the owner linked to a piece, newest first */
  linked: LinkedPostView[];
  /** `requestId` of the confirmations this server received and is still checking: not in `publications` yet, and they may be */
  preparing: string[];
  /** record files that cannot be read; while there is one, nothing new is published (it could be a duplicate) */
  unreadable: string[];
  /** seconds until it is worth asking for a refresh; null = nothing in progress */
  refreshAfter: number | null;
}

/** The same file, already published, on its way or in doubt on what is, or may be, the same account. */
export interface PublishDuplicate {
  /** the account asked for */
  account: string;
  /** what `allowDuplicates` has to name */
  publication: string;
  /** name and connection it had in that publication */
  accountName: string;
  connection: string;
  state: TargetState;
  when: string | null;
  url: string | null;
  /** false: it may be another account (another connection, or the same visible name), or the record is `foreign` */
  certain: boolean;
  foreign: boolean;
  /** a post of this piece made elsewhere: it is not known whether it is the same file */
  linked?: true;
}

/** In the answer of POST /api/project/final/reopen: what that piece still has scheduled, or may have. Nothing was cancelled. */
export interface ScheduledOfPiece {
  publications: PublicationView[];
  /** false: some record could not be read, so there may be more */
  complete: boolean;
}

/** POST …/validate */
export interface PublishCheck {
  ok: boolean;
  problems: PublishProblem[];
  /** they do not make `ok` false, but publishing needs each one in `allowDuplicates` */
  duplicates: PublishDuplicate[];
  connection: string;
  provider: string;
  publicUpload: boolean;
  video: { file: string; from: string; sha256: string; size: number; approvedAt: string };
  cover: Publication["cover"];
  when: string | null;
  accounts: PublishAccount[];
}

export type PublishErrorCode =
  | "no_final" | "final_reopened" | "final_changed" | "final_unverifiable"
  | "no_connection" | "confirm_change" | "provider_unavailable" | "provider_error" | "reconnect"
  | "problems" | "already_published" | "request_reused" | "unreadable_record"
  | "choose_date" | "not_supported" | "not_failed" | "not_scheduled" | "not_in_doubt" | "still_sending" | "foreign_record" | "signature_unavailable"
  | "already_linked" | "post_not_found";
