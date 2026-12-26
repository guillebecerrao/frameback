/**
 * Zernio adapter (EP-008, BL-133): Instagram Reels, TikTok and YouTube Shorts over its API v2 (https://docs.zernio.com).
 *
 * What it does, in order: ask for an upload address, PUT the file there, confirm it, check the post (`/posts/validations`)
 * and create it (`POST /posts`). Nothing exists at Zernio before that last call, so any earlier failure is certain. From it
 * on, only a refusal documented as "nothing was created" is; the rest stays in doubt and `find` settles it: the
 * idempotency key is also sent as the post's `externalId`, which the list can be filtered by.
 *
 * Network: https to api.zernio.com and to the upload address it answers (`uploadAllowed`), no redirects, no proxy. The key
 * goes to api.zernio.com only. Answers are limited in size and time, and validated.
 *
 * `CONFIRM`: not clear in the documentation, or only documented for v1; to be checked with a real account (BL-131).
 */
import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { NetworkCapabilities, PostMetrics, PostSamples, ProviderAccounts, ProviderCapabilities, ProviderResult, PublishNetwork, PublishProblem, RecentPosts } from "../../core/index.js";
import { PUBLISH_NETWORKS, PostFile, REF_PATTERN, networkLink, userIn } from "../../core/index.js";
import { ProviderError, cleanText, type MediaFile, type OutgoingPublication, type ProviderContext, type PublishProvider } from "./provider.js";

const MAX_ANSWER = 5 * 1024 * 1024;
const CALL_MS = 25_000; // under the deadline of an ordinary question, so the reason is known
const CREATE_MS = 120_000;
const UPLOAD_IDLE_MS = 120_000;
const MAX_WAIT_S = 60;
const MAX_WAITS = 2;
const ACCOUNT_PAGES = 5;
const FIND_PAGES = 20;
/** Zernio looks for due posts every minute, and uploads to YouTube up to 15 minutes early: later than this, a cancel is not certain */
const CANCEL_MARGIN_MS = { instagram: 2 * 60_000, tiktok: 2 * 60_000, youtube: 17 * 60_000 };

const VIDEO_TYPES: Record<string, string> = { mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm" };
const IMAGE_TYPES: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const VIDEO_FORMATS: Record<PublishNetwork, string[]> = { instagram: ["mp4", "mov"], tiktok: ["mp4", "mov", "webm"], youtube: ["mp4", "mov", "webm"] };
const COVER_FORMATS: Record<PublishNetwork, string[]> = { instagram: ["jpg", "jpeg", "png"], tiktok: ["jpg", "jpeg", "png", "webp"], youtube: ["jpg", "jpeg", "png"] };
/** Instagram: CONFIRM, documented for feed images, not for the cover of a Reel */
const COVER_MAX: Record<PublishNetwork, number> = { instagram: 8 * 1024 ** 2, tiktok: 20 * 1024 ** 2, youtube: 50 * 1024 ** 2 };
const TIKTOK_PRIVACY: Record<string, string> = { public: "PUBLIC_TO_EVERYONE", followers: "FOLLOWER_OF_CREATOR", friends: "MUTUAL_FOLLOW_FRIENDS", private: "SELF_ONLY" };
const COMMERCIAL: Record<string, string> = { none: "none", own: "brand_organic", "third-party": "brand_content" };

/** Codes of a 4xx that do not prove that nothing was created. */
const AMBIGUOUS = new Set(["platform_api_error", "idempotency_conflict", "idempotency_key_reused", "internal_error", "temporarily_unavailable"]);
const RECONNECT = new Set(["account_disconnected", "account_reconnect_required", "reconnect_required", "account_scope_missing", "account_read_only"]);
/**
 * The only reasons that prove that a failed network did not go out. With any other (a limit, a transient error of the network or
 * of Zernio, an unknown one) it may still appear: Instagram documents it, and Zernio sends some of them again by itself.
 */
const PROOF = new Set(["auth_expired", "user_content", "account_issue", "platform_rejected", "quota_exhausted"]);

/** Whatever the category says, these are no proof: the network was still working on it, or it already has the video. */
const NO_PROOF = [
  /timed?[\s-]*out|too long to|took too long|taking (too long|longer)|deadline exceeded|no response/i,
  /still (being )?process|still in progress|(not|n't) (yet )?finished/i,
  /duplicate|identical (content|video|post)|already (been )?(posted|published|uploaded|shared)/i,
];

const Id = z.string().regex(REF_PATTERN);
const Page = z.object({ nextCursor: z.string().min(1).max(4096).nullish(), hasMore: z.boolean() });
const Accounts = z.object({
  data: z.array(z.object({ id: Id, platform: z.string(), profileId: z.string(), username: z.string(), displayName: z.string().nullish(), status: z.string(), isActive: z.boolean(), needsReconnection: z.boolean(), isEnabled: z.boolean() })),
  pagination: Page,
});
const Profiles = z.object({ data: z.array(z.object({ id: Id, name: z.string() })), pagination: Page });
/** this id is only used to confirm the upload: longer than a reference is fine */
const UploadId = z.string().regex(/^(?!(?:.*\/)?\.+(?:\/|$))[A-Za-z0-9._:+/=-]{1,1024}$/);
const Upload = z.object({ id: UploadId, uploadUrl: z.string().max(8192) });
const Uploaded = z.object({ url: z.url({ protocol: /^https$/ }).max(2048), status: z.literal("completed") });
const PostMedia = z.object({ mediaItems: z.array(z.object({ type: z.unknown(), filename: z.unknown(), size: z.unknown() }).nullable().catch(null)) });
const Post = z.object({
  id: Id,
  status: z.string(),
  externalId: z.string().nullish(),
  scheduledFor: z.string().nullish(),
  platforms: z.array(z.object({
    accountId: z.string(),
    platform: z.string(),
    status: z.string(),
    scheduledFor: z.string().nullish(),
    platformPostUrl: z.string().nullish(),
    error: z.object({ message: z.string().nullish(), category: z.string().nullish() }).nullish(),
    /** only with WITH_OPTIONS. It is extra news: an unexpected shape must not hide the state of the post */
    platformOptions: z.object({ droppedCollaborators: z.array(z.object({ username: z.string(), reason: z.string().nullish().catch(null) }).nullable().catch(null)).optional() }).nullish().catch(null),
  })),
});
type Post = z.infer<typeof Post>;
/** Zernio tells who Instagram left out of the collaborators only in `platformOptions`, and only when asked for them. */
const WITH_OPTIONS = { include: "platformOptions" };
/** Zernio documents 3 collaborators and no maximum of tags: 20 is Frameback's own limit. */
const PEOPLE: NetworkCapabilities["people"] = [{ id: "collaborators", max: 3 }, { id: "userTags", max: 20 }];
const Posts = z.object({ data: z.array(Post), pagination: Page });
const Validation = z.object({ valid: z.boolean(), issues: z.array(z.object({ severity: z.string(), platform: z.string(), message: z.string() })) });
const Limits = z.object({
  canPostMore: z.boolean(),
  privacyLevels: z.array(z.object({ value: z.string() })).optional(),
  postingLimits: z.object({ maxVideoDurationSec: z.number(), interactionSettings: z.record(z.string(), z.unknown()) }).optional(),
});
const Verified = z.object({
  apiKeyId: Id.nullable(),
  key: z.object({ permission: z.string(), scope: z.string() }).nullable(),
  access: z.object({ disabledResourceGroups: z.array(z.string()), readOnlyResourceGroups: z.array(z.string()), readOnly: z.boolean() }),
});
const Failure = z.object({ error: z.object({ code: z.string(), message: z.string(), details: z.object({ scope: z.unknown() }).nullish().catch(null) }) });

const Sample = z.record(z.string(), z.unknown());
const SAMPLES_MAX = "2000";

/**
 * One network of a post in `GET /metrics/posts`. Checked row by row: one that is not understood does not hide the others.
 * Ours comes with `postId`; one published outside Zernio only with `externalPostId`, which the same filter accepts.
 */
const MetricRow = z.object({
  postId: Id.nullish(),
  externalPostId: Id.nullish(),
  accountId: Id,
  profileId: z.string().nullish(),
  platform: z.enum(PUBLISH_NETWORKS),
  platformPostUrl: z.string().nullish().catch(null),
  publishedAt: z.string().nullish().catch(null),
  lastSyncedAt: z.string().nullish().catch(null),
  syncStatus: z.string().catch(""),
  metrics: z.record(z.string(), z.unknown()).nullish().catch(null),
  // `include=post`: its text was seen with a real account as `content`; taken from the row itself too, in case it comes there
  content: z.string().nullish().catch(null),
  post: z.object({ content: z.string().nullish() }).nullish().catch(null),
});
const MetricRows = z.object({ data: z.array(z.unknown()) }).transform(({ data }) => data.slice(0, 2000).flatMap((r) => MetricRow.safeParse(r).data ?? []));
/** With `include=samples`: one per time Zernio read the numbers, oldest first. */
const SampleRow = MetricRow.extend({ samples: z.unknown().optional().transform((list) => (Array.isArray(list) ? list.filter((x): x is Record<string, unknown> => Sample.safeParse(x).success) : [])) });
const SampleRows = z.object({ data: z.array(z.unknown()) }).transform(({ data }) => data.slice(0, 2000).flatMap((r) => SampleRow.safeParse(r).data ?? []));

/** The resource groups of a key, as the documentation lists them. Publishing needs the first two, and the metrics the third. */
const KEY_GROUPS = ["publishing", "accounts", "analytics", "engagement", "messages", "contacts", "ads", "telephony", "billing", "webhooks", "commerce", "calendar", "files", "creator_campaigns", "money"];

/** An answer that is not a success. `code` is null when it is not one of Zernio's own errors. */
class Refused extends Error {
  constructor(readonly status: number, readonly code: string | null, message: string, readonly scoped: boolean, readonly retryAfter: number | null) {
    super(message);
  }

  /** Did this answer to a call that creates or sends something prove that it did not? */
  get certain(): boolean {
    if (this.status === 429) return this.scoped; // a limit of Zernio; one of the network may come halfway
    return this.status >= 400 && this.status < 500 && this.code !== null && !AMBIGUOUS.has(this.code);
  }

  toProviderError(): ProviderError {
    const wait = this.status === 429 ? ` Try again ${this.retryAfter ? `in ${this.retryAfter} s` : "later"}` : "";
    if (this.status === 401 && this.code === "invalid_credentials") return new ProviderError("rejected", "Zernio does not accept the key: it is wrong, revoked or expired. Connect again with a new one", "connection");
    if (this.code === "post_not_found") return new ProviderError("rejected", "Zernio no longer has this publication: it was deleted there, or the key cannot see it. Retry cannot repeat it: look at the network and, if it is not there, publish the piece again");
    if (this.code === "duplicate_content") return new ProviderError("rejected", "Zernio already has this same content for one of these accounts in the last 24 hours: look there before trying again");
    const account = !!this.code && RECONNECT.has(this.code); // of one account: the posts of the others can be asked about
    const about = this.status === 429 || (!account && [401, 402, 403].includes(this.status)) ? "connection" : this.status >= 500 ? "unclear" : "request";
    return new ProviderError(account ? "reconnect" : "rejected", `Zernio refused it: ${this.message}${wait}`, about);
  }
}

/** The way in for every text of Zernio that is stored or shown: cleaned first, cut after. */
const textOf = (ctx: ProviderContext, text: string, max = 330) => {
  const clean = cleanText(text, ctx.key, max + 1);
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
};
/** One segment of a path, whatever the id brings. */
const segment = (id: string) => {
  if (!id || /^\.+$/.test(id)) throw new Error("not an id");
  return encodeURIComponent(id);
};
const extension = (f: MediaFile) => /\.([a-z0-9]+)$/i.exec(f.name)?.[1].toLowerCase() ?? "";
const isNetwork = (v: string): v is PublishNetwork => (PUBLISH_NETWORKS as readonly string[]).includes(v);

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

/** One request: no redirects, no shared connections, no proxy, and a limit on time and size. */
function send(url: URL, o: { method: string; headers: Record<string, string | number>; signal: AbortSignal; body?: string | Readable; totalMs?: number; idleMs?: number }): Promise<Answer> {
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const end = (fn: () => void) => {
      clearTimeout(timer);
      fn();
      req.destroy();
      if (o.body && typeof o.body !== "string") o.body.destroy();
    };
    const fail = (e: Error) => end(() => reject(e));
    const req = (url.protocol === "https:" ? https : http).request(url, { method: o.method, headers: o.headers, signal: o.signal, agent: false, rejectUnauthorized: true }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_ANSWER) fail(new Error("the answer is too large"));
        else chunks.push(c);
      });
      res.on("error", fail);
      res.on("close", () => fail(new Error("the answer was cut"))); // after "end" it changes nothing
      res.on("end", () => {
        if (!res.complete) return fail(new Error("the answer was cut"));
        if (res.statusCode! < 300 && !req.writableFinished) return fail(new Error("answered before receiving everything"));
        end(() => resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
      });
    });
    req.on("error", fail);
    if (o.totalMs) timer = setTimeout(() => fail(new Error("timeout")), o.totalMs);
    if (o.idleMs) req.setTimeout(o.idleMs, () => fail(new Error("timeout")));
    if (o.body && typeof o.body !== "string") pipeline(o.body, req, (e) => e && fail(e));
    else req.end(o.body);
  });
}

export interface ZernioOptions {
  api: string;
  uploadAllowed: (url: URL) => boolean;
}

/** Not configurable by the user: only a test passes something else. */
const PRODUCTION: ZernioOptions = {
  api: "https://api.zernio.com/v2",
  // CONFIRM: the only address in the documentation is in the v1 guide (`<bucket>.r2.cloudflarestorage.com`). The bucket is not
  // documented, so this does not prove that it is Zernio's: it only keeps the file away from any other kind of address.
  uploadAllowed: (u) => u.protocol === "https:" && u.port === "" && !u.username && !u.password && /^[a-z0-9.-]+\.r2\.cloudflarestorage\.com$/.test(u.hostname),
};

interface CallOptions {
  query?: Record<string, string | undefined>;
  body?: unknown;
  idempotencyKey?: string;
  totalMs?: number;
  /** runs just before each attempt; what it throws stops the call */
  before?: () => void;
  /** wait and repeat when Zernio says "too many requests" and that it changed nothing */
  patient?: boolean;
}

export class ZernioProvider implements PublishProvider {
  readonly id = "zernio";
  readonly label = "Zernio";
  private readonly opts: ZernioOptions;

  constructor(opts: Partial<ZernioOptions> = {}) {
    this.opts = { ...PRODUCTION, ...opts };
  }

  capabilities(): ProviderCapabilities {
    const ask = <T extends string>(id: T) => ({ id, required: true });
    const may = <T extends string>(id: T) => ({ id, required: false });
    const confirm = <T extends string>(id: T) => ({ id, required: true, confirm: true });
    return {
      profiles: true,
      publicUpload: true,
      networks: [
        { network: "instagram", schedule: true, cover: ["image", "frame"], titleMax: null, textMax: 2200, maxDuration: 900, maxBytes: 5 * 1024 ** 3, options: [may("comments"), may("aiContent")], people: PEOPLE },
        {
          network: "tiktok", schedule: true, cover: ["image", "frame"], titleMax: null, textMax: 2200, maxDuration: 600, maxBytes: 4 * 1024 ** 3,
          options: [{ ...ask("visibility"), values: Object.keys(TIKTOK_PRIVACY) }, ask("comments"), ask("duet"), ask("stitch"), may("aiContent"), may("commercial"), confirm("previewConfirmed"), confirm("consentGiven")],
        },
        // up to 3 minutes YouTube makes it a Short by itself; longer ones are out of this adapter's scope
        { network: "youtube", schedule: true, cover: ["image"], titleMax: 100, textMax: 5000, maxDuration: 180, maxBytes: 5 * 1024 ** 3, options: [{ ...ask("visibility"), values: ["public", "unlisted", "private"] }, ask("madeForKids"), may("aiContent")] },
      ],
    };
  }

  // ------------------------------------------------------------------ calls ----

  private async call<S extends z.ZodType>(ctx: ProviderContext, schema: S, method: string, path: string, o: CallOptions = {}): Promise<z.infer<S>> {
    const url = new URL(this.opts.api + path);
    for (const [k, v] of Object.entries(o.query ?? {})) if (v !== undefined) url.searchParams.set(k, v);
    const body = o.body === undefined ? undefined : JSON.stringify(o.body);
    const headers: Record<string, string | number> = { Authorization: `Bearer ${ctx.key}`, Accept: "application/json", "Accept-Encoding": "identity", "User-Agent": "frameback" };
    if (body !== undefined) Object.assign(headers, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
    if (o.idempotencyKey) headers["Idempotency-Key"] = o.idempotencyKey;
    for (let waits = 0; ; waits++) {
      ctx.signal.throwIfAborted();
      o.before?.();
      const res = await send(url, { method, headers, signal: ctx.signal, body, totalMs: o.totalMs ?? CALL_MS });
      if (res.status >= 200 && res.status < 300) return schema.parse(JSON.parse(res.text)) as z.infer<S>;
      const e = this.refused(ctx, res);
      const wait = e.retryAfter ?? 10;
      if (!o.patient || e.status !== 429 || !e.scoped || wait > MAX_WAIT_S || waits >= MAX_WAITS) throw e;
      await sleep(wait * 1000, undefined, { signal: ctx.signal });
    }
  }

  private refused(ctx: ProviderContext, res: Answer): Refused {
    let body: unknown = null;
    try {
      body = JSON.parse(res.text);
    } catch {
      // not one of Zernio's errors
    }
    const error = Failure.safeParse(body).data?.error;
    const after = /^\d{1,6}$/.test(String(res.headers["retry-after"])) ? Number(res.headers["retry-after"]) : null;
    return new Refused(res.status, error?.code ?? null, error ? textOf(ctx, error.message) : `unexpected answer ${res.status}`, !!error?.details?.scope, after);
  }

  /** For questions: a clear refusal is told with its reason; no answer is "unknown". */
  private async read<S extends z.ZodType>(ctx: ProviderContext, schema: S, path: string, query?: CallOptions["query"]): Promise<z.infer<S>> {
    try {
      return await this.call(ctx, schema, "GET", path, { query });
    } catch (e) {
      throw e instanceof Refused && e.code ? e.toProviderError() : e;
    }
  }

  private post(ctx: ProviderContext, ref: string): Promise<Post> {
    return this.read(ctx, Post, `/posts/${segment(ref)}`, WITH_OPTIONS);
  }

  /** The post, only if Zernio says that it was created with `key`: before deleting it or sending it again. */
  private async ownPost(ctx: ProviderContext, ref: string, key: string): Promise<Post> {
    const post = await this.post(ctx, ref);
    if (!key || post.externalId !== key) throw new ProviderError("rejected", "Zernio does not say that this post is the one Frameback made, so nothing was changed: do it at Zernio");
    return post;
  }

  // --------------------------------------------------------------- accounts ----

  private async pages<T>(read: (cursor: string | undefined) => Promise<{ data: T[]; pagination: z.infer<typeof Page> }>): Promise<T[]> {
    const out: T[] = [];
    let cursor: string | undefined;
    for (let i = 0; i < ACCOUNT_PAGES; i++) {
      const page = await read(cursor);
      out.push(...page.data);
      if (!page.pagination.hasMore) return out;
      cursor = page.pagination.nextCursor ?? undefined;
      if (!cursor) break;
    }
    throw new ProviderError("rejected", "this key reaches too many accounts: use one limited to the profiles you publish with");
  }

  async listAccounts(ctx: ProviderContext): Promise<ProviderAccounts> {
    const [profiles, accounts] = await Promise.all([
      this.pages((cursor) => this.read(ctx, Profiles, "/profiles", { limit: "100", cursor })),
      this.pages((cursor) => this.read(ctx, Accounts, "/accounts", { limit: "100", platform: PUBLISH_NETWORKS.join(","), cursor })),
    ]);
    return {
      profiles: profiles.map((p) => ({ id: p.id, name: textOf(ctx, p.name, 190) })),
      accounts: accounts.flatMap((a) => {
        if (!isNetwork(a.platform) || !a.isEnabled) return []; // connected for ads only
        const name = a.platform === "youtube" ? a.displayName || a.username : `@${a.username.replace(/^@/, "")}`;
        // a parked account does not publish either until the owner acts at Zernio
        return [{ id: a.id, network: a.platform, name: textOf(ctx, name, 190), profile: a.profileId || null, status: a.status === "connected" && a.isActive && !a.needsReconnection ? "connected" as const : "reconnect" as const }];
      }),
    };
  }

  async keyAdvice(ctx: ProviderContext): Promise<string[]> {
    const { apiKeyId, key, access } = await this.read(ctx, Verified, "/auth/verify");
    const out: string[] = [];
    const closed = (group: string) => access.disabledResourceGroups.includes(group);
    if (access.readOnly || key?.permission === "read" || closed("publishing") || access.readOnlyResourceGroups.includes("publishing")) out.push("This key cannot publish: it needs read-write permission on publishing.");
    if (key?.scope === "full") out.push("This key reaches every profile. A key limited to the profiles you use is safer.");
    if (closed("analytics")) out.push("This key cannot read analytics, so how your posts do will not be shown. That is optional.");
    const extra = KEY_GROUPS.slice(3).filter((g) => !closed(g));
    if (extra.length) out.push(`This key can do more than needed (${extra.join(", ")}). Frameback only needs publishing, accounts and, to show how your posts do, analytics.`);
    if (apiKeyId) {
      // only a full key may read itself
      const info = await this.call(ctx, z.object({ expiresAt: z.string().nullable() }), "GET", `/api-keys/${segment(apiKeyId)}`).catch(() => null);
      if (!info) out.push("Frameback cannot see whether this key expires. Prefer one with an expiry date.");
      else if (!info.expiresAt) out.push("This key never expires. Prefer one with an expiry date.");
    }
    return out;
  }

  // ----------------------------------------------------------------- checks ----

  /** Everything that can be known without uploading. Zernio's own check needs the uploaded file, so `publish` makes it. */
  async validate(ctx: ProviderContext, p: OutgoingPublication): Promise<PublishProblem[]> {
    const out = this.fileProblems(p);
    for (const t of p.targets) {
      if (t.network === "youtube") continue;
      const add = (code: string, message: string, blocking = true) => out.push({ account: t.account, code, message, blocking });
      let limits: z.infer<typeof Limits>;
      try {
        limits = await this.call(ctx, Limits, "GET", `/accounts/${segment(t.account)}/publishing-limits`);
      } catch (e) {
        if (!(e instanceof Refused) || !e.code || e.status >= 500) throw e;
        if (e.status === 429 && e.scoped) throw e.toProviderError();
        // the network itself answers "too many" here
        if (e.status === 429) add("network_limit", "this network takes no more publications from this account right now", !p.when);
        else if (RECONNECT.has(e.code)) add("reconnect", "connect this account again at the provider");
        else add("provider_rule", e.toProviderError().message);
        continue;
      }
      if (!limits.canPostMore) add("network_limit", "this account cannot publish more right now", !p.when);
      if (t.network !== "tiktok") continue;
      const { privacyLevels, postingLimits } = limits;
      if (!privacyLevels || !postingLimits) throw new Error("incomplete answer");
      if (!privacyLevels.some((l) => l.value === TIKTOK_PRIVACY[String(t.options.visibility)])) {
        const allowed = Object.keys(TIKTOK_PRIVACY).filter((v) => privacyLevels.some((l) => l.value === TIKTOK_PRIVACY[v]));
        add("visibility_not_allowed", `this TikTok account does not offer that visibility; it offers: ${allowed.join(", ") || "none"}`);
      }
      if (t.options.commercial === "third-party" && t.options.visibility === "private") add("visibility_not_allowed", "TikTok does not take a paid partnership as private");
      if (p.duration !== null && p.duration > postingLimits.maxVideoDurationSec) add("too_long", `this TikTok account takes videos of up to ${postingLimits.maxVideoDurationSec} s`);
      for (const [option, names] of [["comments", ["allow_comment", "allowComment"]], ["duet", ["allow_duet", "allowDuet"]], ["stitch", ["allow_stitch", "allowStitch"]]] as const) {
        // CONFIRM: the names inside `interactionSettings` are documented for v1 only
        const setting = names.map((n) => postingLimits.interactionSettings[n]).find((x) => x) as { enabled?: unknown } | undefined;
        if (setting?.enabled === false && t.options[option] === true) add("option_not_allowed", `'${option}' is turned off in this TikTok account`);
      }
    }
    return out;
  }

  private fileProblems(p: OutgoingPublication): PublishProblem[] {
    const out: PublishProblem[] = [];
    for (const t of p.targets) {
      const add = (code: string, message: string) => out.push({ account: t.account, code, message, blocking: true });
      if (!VIDEO_FORMATS[t.network].includes(extension(p.video))) add("file_type", `this network takes ${VIDEO_FORMATS[t.network].join(", ")} videos`);
      if (p.cover?.kind !== "image") continue;
      if (!COVER_FORMATS[t.network].includes(extension(p.cover.file))) add("cover_type", `this network takes ${COVER_FORMATS[t.network].join(", ")} covers`);
      if (p.cover.file.size > COVER_MAX[t.network]) add("cover_too_large", `the cover is too large for this network; at most ${COVER_MAX[t.network] / 1024 ** 2} MB`);
    }
    return out;
  }

  // ------------------------------------------------------------- publishing ----

  /** Uploads a file and answers its public address. The name there is neutral: the real one may say whose video it is. */
  private async upload(ctx: ProviderContext, file: MediaFile, what: "video" | "cover", key: string): Promise<string> {
    const ext = extension(file);
    const type = (what === "video" ? VIDEO_TYPES : IMAGE_TYPES)[ext];
    const up = await this.call(ctx, Upload, "POST", "/media/uploads", { body: { filename: `${what}.${ext}`, contentType: type, size: file.size }, idempotencyKey: `${key}-${what}`, patient: true });
    const url = URL.canParse(up.uploadUrl) ? new URL(up.uploadUrl) : null;
    if (!url || !this.opts.uploadAllowed(url)) throw new ProviderError("rejected", `Zernio gave an upload address that this version does not accept (${url ? textOf(ctx, url.hostname, 100) : "unreadable"}); nothing was sent there`);
    const res = await send(url, { method: "PUT", headers: { "Content-Type": type, "Content-Length": file.size }, signal: ctx.signal, body: file.open(), idleMs: UPLOAD_IDLE_MS });
    if (res.status < 200 || res.status >= 300) throw new ProviderError("rejected", `the storage of Zernio refused the file (${res.status}); nothing was published`);
    return (await this.call(ctx, Uploaded, "POST", `/media/uploads/${segment(up.id)}/complete`, { patient: true })).url;
  }

  private destination(t: OutgoingPublication["targets"][number], cover: OutgoingPublication["cover"], coverUrl: string | null): Record<string, unknown> {
    const o = t.options;
    const frame = cover?.kind === "frame" ? Math.round(cover.at * 1000) : undefined;
    const thumbnailUrl = coverUrl ?? undefined;
    const platformOptions = {
      instagram: () => ({ thumbnailUrl, thumbOffset: frame, commentsEnabled: o.comments, isAiGenerated: o.aiContent, collaborators: t.collaborators?.length ? t.collaborators : undefined, userTags: t.userTags?.length ? t.userTags.map((username) => ({ username })) : undefined }),
      tiktok: () => ({
        privacyLevel: TIKTOK_PRIVACY[String(o.visibility)],
        allowComment: o.comments,
        allowDuet: o.duet,
        allowStitch: o.stitch,
        commercialContentType: o.commercial === undefined ? undefined : COMMERCIAL[String(o.commercial)],
        videoMadeWithAi: o.aiContent,
        // what the person said for this publication; `publish` refuses to go on without them
        contentPreviewConfirmed: o.previewConfirmed,
        expressConsentGiven: o.consentGiven,
        thumbnailUrl,
        videoCoverTimestampMs: frame,
      }),
      youtube: () => ({ title: t.title, visibility: o.visibility, madeForKids: o.madeForKids, containsSyntheticMedia: o.aiContent, thumbnailUrl }),
    }[t.network]();
    return { platform: t.network, accountId: t.account, customContent: t.text || undefined, platformOptions };
  }

  async publish(ctx: ProviderContext, p: OutgoingPublication, key: string): Promise<ProviderResult> {
    if (p.targets.some((t) => t.network === "tiktok" && (t.options.previewConfirmed !== true || t.options.consentGiven !== true)))
      throw new ProviderError("rejected", "TikTok needs the person to confirm the preview and to consent; nothing was sent");
    const problem = this.fileProblems(p)[0];
    if (problem) throw new ProviderError("rejected", problem.message);

    let body: Record<string, unknown>;
    try {
      const video = await this.upload(ctx, p.video, "video", key);
      const cover = p.cover?.kind === "image" ? await this.upload(ctx, p.cover.file, "cover", key) : null;
      body = {
        mediaItems: [{ type: "video", url: video }],
        platforms: p.targets.map((t) => this.destination(t, p.cover, cover)),
        ...(p.when ? { scheduledFor: p.when } : { publishNow: true }),
        externalId: key,
      };
      const check = await this.call(ctx, Validation, "POST", "/posts/validations", { body, totalMs: CREATE_MS, patient: true });
      const errors = check.issues.filter((i) => i.severity === "error");
      if (!check.valid || errors.length) throw new ProviderError("rejected", textOf(ctx, `Zernio found problems: ${errors.map((i) => `${i.platform}: ${i.message}`).join(" · ") || "no detail"}`, 450));
    } catch (e) {
      // the post does not exist yet, so all of this is certain
      if (e instanceof ProviderError) throw e;
      if (e instanceof Refused) throw e.toProviderError();
      throw new ProviderError("rejected", "the upload to Zernio did not finish; nothing was published");
    }
    // Zernio publishes a past date at once, and the person did not choose that
    const before = () => {
      if (p.when && Date.parse(p.when) <= Date.now()) throw new ProviderError("choose_date", "the date passed before the upload ended; nothing was published. Choose now or another date");
    };
    const created = await this.creating(async () => this.result(ctx, await this.call(ctx, Post, "POST", "/posts", { body, idempotencyKey: key, totalMs: CREATE_MS, patient: true, before })));
    // this answer does not say who was left out: with guests it is "published" when the next question, which does, says so
    for (const t of created.targets) if (t.state === "published" && p.targets.some((x) => x.account === t.account && x.collaborators?.length)) t.state = "publishing";
    return created;
  }

  /** A call that may put something out: only a clear refusal is certain. */
  private async creating<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw e instanceof Refused && e.certain ? e.toProviderError() : e;
    }
  }

  // ------------------------------------------------------------- afterwards ----

  async find(ctx: ProviderContext, key: string): Promise<ProviderResult | null> {
    let cursor: string | undefined;
    for (let i = 0; i < FIND_PAGES; i++) {
      const page = await this.read(ctx, Posts, "/posts", { externalId: key, includeHidden: "true", limit: "100", cursor, ...WITH_OPTIONS });
      const found = page.data.find((x) => x.externalId === key);
      if (found) return this.result(ctx, found);
      if (!page.pagination.hasMore) return null;
      cursor = page.pagination.nextCursor ?? undefined; // an empty page is not the end of the list
      if (!cursor) break;
    }
    throw new Error("the list did not end"); // not the same as "it is not there"
  }

  async status(ctx: ProviderContext, ref: string): Promise<ProviderResult> {
    return this.result(ctx, await this.post(ctx, ref));
  }

  /**
   * Deleting is how a scheduled post is cancelled, and afterwards Zernio knows nothing about it. So only when no network is on
   * its way and there is time enough for "cancelled" to be true.
   */
  async cancel(ctx: ProviderContext, ref: string, key: string): Promise<ProviderResult> {
    const post = await this.ownPost(ctx, ref, key);
    const now = this.result(ctx, post);
    const scheduled = now.targets.filter((t) => t.state === "scheduled");
    if (!scheduled.length) return now;
    if (now.targets.some((t) => t.state === "publishing")) throw new ProviderError("rejected", "part of it is already going out: wait until it ends and cancel the rest, or do it at Zernio");
    for (const leg of post.platforms)
      if (isNetwork(leg.platform) && stateOf(post, leg) === "scheduled" && dueAt(post, leg) - Date.now() < CANCEL_MARGIN_MS[leg.platform])
        throw new ProviderError("rejected", `it is too close to its time to be sure that ${leg.platform} is cancelled${leg.platform === "youtube" ? " (Zernio uploads to YouTube up to 15 minutes before)" : ""}: look at Zernio`);
    try {
      await this.call(ctx, z.object({ deleted: z.literal(true) }), "DELETE", `/posts/${segment(ref)}`);
    } catch (e) {
      if (e instanceof Refused && e.certain) throw e.toProviderError();
      // the answer was lost: it was there a moment ago, so if it is not now, it was deleted
      const gone = await this.call(ctx, Post, "GET", `/posts/${segment(ref)}`).then(() => false, (x) => x instanceof Refused && x.code === "post_not_found");
      if (!gone) throw e;
    }
    return { ref, targets: now.targets.map((t) => (t.state === "scheduled" ? { account: t.account, network: t.network, state: "cancelled" } : t)) };
  }

  async retry(ctx: ProviderContext, ref: string, account: string, key: string): Promise<ProviderResult> {
    // the call itself takes no idempotency key: it repeats only what failed, and is sent once
    const post = await this.ownPost(ctx, ref, key);
    const now = this.result(ctx, post);
    const [leg, twin] = post.platforms.filter((l) => l.accountId === account);
    if (!leg || !isNetwork(leg.platform)) throw new ProviderError("rejected", "Zernio does not have this account in the publication");
    if (twin) throw new ProviderError("rejected", "Zernio has this account in more than one network: repeat it there");
    if (leg.status !== "failed") return now; // the person may have closed a failure without proof, so it is not asked for here
    if (post.status !== "failed" && post.status !== "partial") throw new ProviderError("rejected", "Zernio only repeats a network when the others have ended: try again then");
    await this.creating(() => this.call(ctx, z.object({ id: z.string() }), "POST", `/posts/${segment(ref)}/retries`, { body: { platforms: [{ platform: leg.platform, accountId: account }] } }));
    return { ref: post.id, targets: [{ account, network: leg.platform, state: "publishing" }] };
  }

  // ---------------------------------------------------------------- metrics ----

  async metrics(ctx: ProviderContext, refs: string[]): Promise<PostMetrics> {
    const rows = await this.read(ctx, MetricRows, "/metrics/posts", { postId: refs.join(",") });
    return {
      posts: rows.flatMap((r) => {
        const ref = [r.postId, r.externalPostId].find((id) => id && refs.includes(id));
        if (!ref) return [];
        const n = r.metrics ?? {};
        const status = r.syncStatus === "synced" ? "ready" as const : r.syncStatus === "pending" ? "pending" as const : "unavailable" as const;
        // milliseconds: documented for v1 (`igReelsAvgWatchTime`) and seen in v2, whose page gives no unit
        const averageWatch = typeof n.averageWatchTime === "number" ? n.averageWatchTime / 1000 : null;
        // whatever is not a number is turned into null by `PostNumbers`
        return [{ ref, account: r.accountId, network: r.platform, status, at: r.lastSyncedAt ?? null, publishedAt: r.publishedAt ?? null, numbers: { views: n.views, likes: n.likes, comments: n.comments, shares: n.shares, saves: n.saves, averageWatch } as PostMetrics["posts"][number]["numbers"] }];
      }),
    };
  }

  /**
   * From the public specification of the v2 API (`include=samples`); CONFIRM with a real account. One post per question: only
   * then are 2000 samples answered instead of the newest 500. How long Zernio keeps them is not documented.
   */
  async samples(ctx: ProviderContext, ref: string, { from, to }: { from: Date; to: Date }): Promise<PostSamples> {
    const day = (d: Date) => d.toISOString().slice(0, 10);
    const rows = await this.read(ctx, SampleRows, "/metrics/posts", { postId: ref, include: "samples", samplesLimit: SAMPLES_MAX, fromDate: day(from), toDate: day(to) });
    return {
      networks: rows.filter((r) => r.postId === ref || r.externalPostId === ref).map((r) => {
        const now = r.metrics ?? {};
        // in a sample a figure is a number also when the network does not give it: the row itself tells (null)
        const given = (s: Record<string, unknown>, key: string) => (typeof now[key] === "number" ? s[key] : null);
        // `watchSeconds` has no documented unit: believed only when the sample of the same moment says the same as the row
        const same = r.samples.find((s) => typeof s.syncedAt === "string" && !!r.lastSyncedAt && Date.parse(s.syncedAt) === Date.parse(r.lastSyncedAt));
        const [a, b] = [now.averageWatchTime, same?.watchSeconds];
        const seconds = typeof a === "number" && typeof b === "number" && a >= 1000 && Math.abs(a / 1000 - b) <= 0.5; // 0.5: it may come rounded
        return {
          account: r.accountId,
          network: r.platform,
          samples: r.samples.map((s) => ({ at: s.syncedAt as string, numbers: { views: given(s, "views"), likes: given(s, "likes"), comments: given(s, "comments"), shares: given(s, "shares"), saves: given(s, "saves"), averageWatch: seconds ? s.watchSeconds : null } as PostSamples["networks"][number]["samples"][number]["numbers"] })),
        };
      }),
    };
  }

  /** The newest 100 of the last 90 days, which is what Zernio lists without dates. */
  async recentPosts(ctx: ProviderContext, profile: string | null): Promise<RecentPosts> {
    if (!profile) throw new ProviderError("rejected", "choose the profile of this project first");
    const rows = await this.read(ctx, MetricRows, "/metrics/posts", { profileId: profile, platform: PUBLISH_NETWORKS.join(","), include: "post", limit: "100" });
    const posts = new Map<string, RecentPosts["posts"][number]>();
    for (const r of rows) {
      const ref = r.postId ?? r.externalPostId;
      if (!ref || (r.profileId && r.profileId !== profile)) continue;
      const post = posts.get(ref) ?? { ref, publishedAt: r.publishedAt ?? null, text: textOf(ctx, r.post?.content ?? r.content ?? "", 140), targets: [] };
      post.targets.push({ account: r.accountId, network: r.platform, url: networkLink(r.platform, r.platformPostUrl) });
      posts.set(ref, post);
    }
    return { posts: [...posts.values()] };
  }

  /** Only the post itself brings `filename` and `size`, and both may be null; a post not made through Zernio has no such detail. */
  async postFile(ctx: ProviderContext, ref: string): Promise<PostFile> {
    const videos = (await this.read(ctx, PostMedia, `/posts/${segment(ref)}`)).mediaItems.filter((m) => m?.type === "video");
    return videos.length === 1 ? PostFile.safeParse({ name: videos[0]!.filename, size: videos[0]!.size }).data ?? null : null;
  }

  // ---------------------------------------------------------------- answers ----

  private result(ctx: ProviderContext, post: Post): ProviderResult {
    return {
      ref: post.id,
      targets: post.platforms.flatMap((leg): ProviderResult["targets"] => {
        if (!isNetwork(leg.platform)) return [];
        const where = { account: leg.accountId, network: leg.platform, url: networkLink(leg.platform, leg.platformPostUrl) };
        const state = stateOf(post, leg);
        if (state === "published") {
          const dropped = (leg.platformOptions?.droppedCollaborators ?? []).flatMap((d) => {
            const username = d && userIn(leg.platform as PublishNetwork, d.username);
            return username ? [{ username, reason: textOf(ctx, d.reason ?? "", 300) }] : [];
          });
          return [{ ...where, state, error: null, ...(dropped.length ? { droppedCollaborators: dropped.slice(0, 20) } : {}) }];
        }
        if (state !== "failed") return state ? [{ ...where, state, error: null }] : [];
        const { category, message } = leg.error ?? {};
        const proven = PROOF.has(category ?? "") && !NO_PROOF.some((r) => r.test(message ?? ""));
        const code = !proven ? "unconfirmed" : category === "auth_expired" ? "reconnect" : "rejected";
        return [{ ...where, state: proven ? "failed" : "checking", error: { code, message: textOf(ctx, message || "the network refused it", 400) } }];
      }),
    };
  }
}

type Leg = Post["platforms"][number];

/** NaN when there is no date: every comparison with it is false. */
const dueAt = (post: Post, leg: Leg) => Date.parse(leg.scheduledFor ?? post.scheduledFor ?? "");

/** null = it does not say how the network is, so it keeps what was known. */
function stateOf(post: Post, leg: Leg): ProviderResult["targets"][number]["state"] | null {
  const later = dueAt(post, leg) > Date.now();
  switch (leg.status) {
    case "published":
      // a scheduled YouTube video is uploaded before its time, and reads "published" from then on
      return leg.platform === "youtube" && later ? "publishing" : "published";
    case "processing":
    case "uploading":
      return "publishing";
    case "failed":
    case "cancelled":
      return leg.status;
    case "pending":
      if (post.status === "cancelled") return "cancelled";
      if (post.status === "draft" || post.status === "pending_approval") return null; // somebody changed it at Zernio
      return later ? "scheduled" : "publishing";
    default:
      return null;
  }
}
