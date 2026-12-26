/**
 * Publishing an approved final, whatever the provider (EP-008, BL-132; PROTOCOL §10.11).
 *
 * Never twice by mistake
 * - The record, with its idempotency key and every network in `checking`, is on disk BEFORE the adapter is called. Nothing
 *   in this file calls `publish` for a record that already exists.
 * - An answer that does not arrive (cut, timeout, dead process) leaves `checking`. Only the provider can settle it: by its
 *   `ref`, or by the key (`find`). "Not there" is believed the second time, at least `settleMs` after the first, and
 *   never while another server may still be uploading (its deadline has not passed: there is no way to know it died).
 * - A network goes to `failed` only with certainty that nothing went out, because `failed` offers a retry.
 * - What was sent with a connection is asked, retried and cancelled with that one (its id), never with its name.
 * - The same approved bytes are not sent again to what is, or may be, an account where they are or may be published, unless
 *   the person names the very publication they accept repeating (`allowDuplicates`).
 * - A failure that the provider reports without proof stays in `checking` with its reason (`unconfirmed`). It is asked about
 *   for `DOUBT_MS`; the owner can settle it at any time.
 * - Only the owner may say that something in doubt did not go out (`close`). The provider is still asked, and it wins.
 * - Decisions are taken under the project lock, re-reading the records, the final, the date and the connection; provider calls
 *   run outside it. What was read before something slow only serves to refuse early.
 * - Only a record signed by this Frameback for this project acts (`signature.ts`). Any other is shown, and counts as a possible
 *   duplicate.
 * - A post made elsewhere and linked by the owner (`LinkedPost`) only serves to look at it, and counts as a possible duplicate of
 *   its piece. It is another kind of record, kept apart: nothing here can retry, cancel or close it.
 *
 * Nothing here runs on a timer: the provider is asked only while somebody looks at the page (`refresh`),
 * or at a list that has something past its date (`confirmDue`). The history of results (`history.ts`) has one, and only reads.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  FRAMEBACK_DIR,
  ProviderAccounts,
  ProviderResult,
  networkLink,
  PublishProblem,
  probeVideo,
  withLock,
  PostFile,
  PostMetrics,
  PostSamples,
  RecentPosts,
  historyCsv,
  historyView,
  type PieceHistory,
  type CachedMetrics,
  type DiscoveredProject,
  type LinkablePosts,
  type LinkedPost,
  type LinkedPostView,
  type ProjectMetrics,
  type ProjectPublishResponse,
  type Publication,
  type PublicationTarget,
  type PublicationView,
  type AllowDuplicates,
  type PublishDuplicate,
  type ScheduledOfPiece,
  type PublishCheck,
  type PublishDraft,
  type PublishOverview,
  type PublishRequest,
  type PublishSettings,
} from "../../core/index.js";
import { plainDir } from "../finals.js";
import { limiter } from "../multicam.js";
import { HashCache, NoClearAnswer, PublishError, RequestRefused, approvedVideos, openApproved, type ApprovedFile } from "./approved.js";
import type { Connection, ConnectionStore } from "./connections.js";
import { HistoryStore } from "./history-store.js";
import { featuresOf, historyOf } from "./history.js";
import { METRICS_FILE, MetricsCache } from "./metrics.js";
import { ProviderError, askProvider, providerView, type OutgoingPublication, type ProviderContext, type Providers, type PublishProvider } from "./provider.js";
import { readLinks, readRecord, readRecords, readSettings, removeLink, writeLink, writeRecord, writeSettings } from "./records.js";
import { localProblems } from "./rules.js";
import { RecordSigner } from "./signature.js";

export interface PublishTiming {
  /** deadline of an ordinary question to the provider */
  askMs: number;
  /** deadline of a whole upload */
  sendMs: number;
  /** how long "not there" must hold before it is believed */
  settleMs: number;
  /** a publication is not asked about more often than this */
  everyMs: number;
  /** the same, while everything left is scheduled for later */
  scheduledEveryMs: number;
}
/** `confirmDue` asks about each publication this often at most. */
const CONFIRM_EVERY_MS = 5 * 60_000;
const TIMING: PublishTiming = { askMs: 30_000, sendMs: 60 * 60_000, settleMs: 60_000, everyMs: 5_000, scheduledEveryMs: 10 * 60_000 };

export interface PublisherOptions {
  connections: ConnectionStore;
  providers: Providers;
  timing?: Partial<PublishTiming>;
  now?: () => number;
}

export interface ProjectRef {
  abs: string;
  dp: DiscoveredProject;
}

interface Account {
  id: string;
  name: string;
  network: PublicationTarget["network"];
  connectionId: string;
}

interface Plan {
  accounts: Account[];
  connection: Connection;
  provider: PublishProvider;
  outgoing: OutgoingPublication;
  video: ApprovedFile;
  cover: ApprovedFile | null;
  check: PublishCheck;
  close(): Promise<void>;
}

const open = (t: PublicationTarget) => t.state === "checking" || t.state === "publishing" || t.state === "scheduled";
/** Closed by the owner without the provider's word: a decision, not a certainty, so the provider is still asked. */
const closed = (t: PublicationTarget) => t.state === "failed" && t.error?.code === "closed_by_owner";
const unconfirmed = (t: PublicationTarget) => t.state === "checking" && t.error?.code === "unconfirmed";
const inDoubt = (t: PublicationTarget) => t.state === "checking" || closed(t);
/** Some networks give the link of what was published some time later. */
const LINK_MS = 24 * 60 * 60_000;
/** How long a failure without proof, or what the owner closed, is still asked about. A network may take two days to process a video. */
const DOUBT_MS = 72 * 60 * 60_000;

const sameName = (a: string, b: string) => a.trim().replace(/^@/, "").toLowerCase() === b.trim().replace(/^@/, "").toLowerCase();

/**
 * Could `t` of `r` be the account `a`? Ids belong to a connection and visible names change and repeat, so under another
 * connection any account of that network could be. Only for warnings and for what the person may accept: never a dead end.
 */
const mayBeSame = (r: Pick<Publication, "connectionId">, t: Pick<PublicationTarget, "network" | "account" | "accountName">, a: Account) => t.network === a.network && (r.connectionId !== a.connectionId || t.account === a.id || sameName(t.accountName, a.name));

/** The records of a project, as `readRecords` sorts them out. */
type Records = { records: Publication[]; foreign: Publication[]; links: LinkedPostView[] };

/** Where these bytes already are, or may be, for each account; and the posts made elsewhere of the same piece, whose bytes are not known. */
function duplicatesOf({ records, foreign, links }: Records, piece: string, sha256: string, accounts: Account[]): PublishDuplicate[] {
  const over = (t: PublicationTarget) => t.state === "failed" || t.state === "cancelled";
  // a foreign record is not believed when it says that nothing went out
  const of = (a: Account, list: Publication[], isForeign: boolean) =>
    list.filter((r) => r.video.sha256 === sha256).flatMap((r) =>
      r.targets
        .filter((t) => (isForeign || !over(t)) && mayBeSame(r, t, a))
        .map((t) => ({ account: a.id, publication: r.id, accountName: t.accountName, connection: r.connection, state: over(t) ? "checking" as const : t.state, when: r.when, url: isForeign ? null : t.url, certain: !isForeign && r.connectionId === a.connectionId && t.account === a.id, foreign: isForeign })),
    );
  const linked = (a: Account) =>
    links.filter((l) => l.piece === piece).flatMap((l) =>
      l.targets.filter((t) => mayBeSame(l, t, a)).map((t) => ({ account: a.id, publication: l.id, accountName: t.accountName, connection: l.connection, state: "published" as const, when: l.publishedAt, url: t.url, certain: false, foreign: l.foreign, linked: true as const })),
    );
  return accounts.flatMap((a) => [...of(a, records, false), ...of(a, foreign, true), ...linked(a)]);
}

/** Only to look at. What it says is not certain, so nothing to press and no words or links that a forger could have chosen. */
function foreignView(rec: Publication): PublicationView {
  const { sender: _s, idempotencyKey: _k, rev: _v, missingSince: _m, targets, ...rest } = rec;
  return {
    ...rest, requestId: "", retryOf: null, foreign: true, canCancel: false, connectionMissing: false, unverifiable: false,
    targets: targets.map(({ sends: _n, droppedCollaborators: _d, ...t }) => ({ ...t, url: null, error: null, canRetry: false, canClose: false })),
  };
}

const foreignLink = (l: LinkedPost): LinkedPostView => ({ ...l, targets: l.targets.map((t) => ({ ...t, url: null })), foreign: true });

/** The network of `rec` to retry; refused when it is not in `failed` (any more), or was sent again since `sends`. */
function stillFailed(rec: Publication | undefined, account: string, sends?: number): PublicationTarget {
  const t = rec?.targets.find((x) => x.account === account && x.state === "failed" && (sends === undefined || x.sends === sends));
  if (!t) throw new PublishError(409, "not_failed", "this network did not fail, or is already being sent again");
  return t;
}

function refuseDuplicates(duplicates: PublishDuplicate[], allowed: AllowDuplicates): void {
  const left = duplicates.filter((d) => !allowed.some((x) => x.account === d.account && x.publication === d.publication));
  const d = left.find((x) => x.certain) ?? left[0];
  if (d) throw new PublishError(409, "already_published", `this video ${d.certain ? "is" : "may be"} already ${d.state === "published" ? "published" : "on its way"} on ${d.accountName}`, { duplicates: left });
}

/** How far a network got. An older answer never takes it back. */
const PROGRESS: Record<PublicationTarget["state"], number> = { checking: 0, failed: 0, cancelled: 0, scheduled: 1, publishing: 2, published: 3 };
const NOT_SENT = { state: "failed", error: { code: "not_sent", message: "it did not reach the provider; nothing was published" } } as const;

/**
 * The only place that takes an answer of the provider (null = "it is not here") into `rec`, as it is on disk now. `asked` is
 * the record when the question was made; meanwhile others may have written. Network by network:
 * - An answer about an earlier send of the network says nothing about the last one.
 * - "It went out" (or is scheduled) always counts, unless something later is already known.
 * - "It failed", without proof, leaves the network in doubt. It does not undo a certainty nor what the owner decided.
 * - Right after a retry a failure may be the old one, so like anything in doubt it has to hold (`settled`).
 * - "It did not" counts only if the network is as it was when asked; and, if it was in doubt, only when `settled`.
 * Returns false when some "it did not" still has to be confirmed.
 */
function applyAnswer(rec: Publication, asked: Publication, answer: ProviderResult | null, settled: boolean): boolean {
  if (answer) rec.ref ??= answer.ref;
  let sure = true;
  for (const t of rec.targets) {
    const was = asked.targets.find((x) => x.account === t.account);
    const a = answer ? answer.targets.find((x) => x.account === t.account && (!x.network || x.network === t.network)) : inDoubt(t) ? NOT_SENT : undefined;
    if (!a || was?.sends !== t.sends || (t.state === "published" && a.state !== "published")) continue;
    const same = t.state === was.state || (inDoubt(t) && inDoubt(was));
    if (a.state === "checking" && (!same || !open(t))) continue;
    if (a.state === "failed" || a.state === "cancelled" || a.state === "checking") {
      if (!same || t.state === "cancelled") continue;
      const retried = t.sends > 1 && a.state !== "cancelled" && !(a.state === "checking" && unconfirmed(t));
      if (!settled && (retried || (inDoubt(t) && a.state !== "checking"))) {
        sure = false;
        continue;
      }
    } else if (!same && (t.state === "cancelled" ? a.state !== "published" : PROGRESS[a.state] < PROGRESS[t.state])) continue;
    if (a.state === "failed") t.error = a.error ?? (inDoubt(t) ? null : t.error) ?? { code: "rejected", message: "the network refused it" };
    else t.error = a.state === "checking" ? { code: "unconfirmed", message: a.error?.message ?? "the provider says it failed, without a reason" } : null;
    t.state = a.state;
    if (a.state === "published" && a.droppedCollaborators) t.droppedCollaborators = a.droppedCollaborators.filter((d, i, all) => all.findIndex((x) => x.username === d.username) === i);
    t.url = ("url" in a && networkLink(t.network, a.url)) || t.url;
  }
  return sure;
}

/** The adapter is certain that the send announced in `started` did not go out. `account`: the only network it is about. */
const failSend = (rec: Publication, started: Publication, error: NonNullable<PublicationTarget["error"]>, account?: string) => {
  for (const t of rec.targets)
    if (inDoubt(t) && (!account || t.account === account) && started.targets.find((x) => x.account === t.account)?.sends === t.sends) Object.assign(t, { state: "failed", error });
};

export class Publisher {
  private readonly timing: PublishTiming;
  private readonly now: () => number;
  private readonly hashes = new HashCache();
  /** this server among all that may share the folder; a PID is not enough (containers repeat them) */
  private readonly self = randomUUID();
  /** publications this process is sending right now */
  private readonly sending = new Set<string>();
  /** confirmations received whose record is not on disk yet (the same one may be there twice) */
  private readonly preparing = new Set<{ project: string; piece: string; requestId: string }>();
  private readonly asked = new Map<string, number>();
  /** publications past their date: since when this server has been finding out, and whether it is asking right now */
  private readonly confirming = new Map<string, { since: string; asking: boolean }>();
  /** questions of `refresh` and `confirmDue`, of all the pages that are open */
  private readonly inTurn = limiter(4);
  private readonly signer: RecordSigner;
  private readonly numbers: MetricsCache;
  readonly history: HistoryStore;
  gathering: { asking: boolean; error: string | null } = { asking: false, error: null };

  constructor(private readonly opts: PublisherOptions) {
    this.timing = { ...TIMING, ...opts.timing };
    this.now = opts.now ?? Date.now;
    this.signer = new RecordSigner(opts.connections.home, opts.connections.root);
    this.numbers = new MetricsCache(this.now, path.join(opts.connections.home, METRICS_FILE), opts.connections.root);
    this.history = new HistoryStore(opts.connections.home, opts.connections.root);
  }

  // ------------------------------------------------------------ connections ----

  private async connections(): Promise<Connection[]> {
    try {
      return await this.opts.connections.all();
    } catch (e) {
      throw new PublishError(409, "no_connection", (e as Error).message); // ConnectionStore's messages never quote the file
    }
  }

  private async connection(name: string): Promise<{ connection: Connection; provider: PublishProvider }> {
    const connection = (await this.connections()).find((c) => c.name === name);
    if (!connection) throw new PublishError(409, "no_connection", `there is no connection '${name}' on this computer (frameback publish list)`);
    const provider = this.opts.providers.get(connection.provider);
    if (!provider) throw new PublishError(409, "provider_unavailable", `this Frameback cannot publish with the provider of '${name}'`);
    return { connection, provider };
  }

  /** The same connection is still there, with the same key. Never waits for another process. */
  private async assertConnection(id: string): Promise<void> {
    const known = await this.opts.connections.all({ known: true }).catch(() => []);
    if (!known.some((c) => c.id === id)) throw new PublishError(409, "no_connection", "the connection is gone or was replaced meanwhile: check it again");
  }

  private async ask<S extends z.ZodType>(connection: Connection, schema: S, call: (ctx: ProviderContext) => Promise<unknown>): Promise<z.infer<S>> {
    try {
      return await askProvider(connection.key, schema, this.timing.askMs, call);
    } catch (e) {
      if (e instanceof ProviderError) throw new (e.about === "request" ? RequestRefused : e.about === "unclear" ? NoClearAnswer : PublishError)(409, e.code === "reconnect" ? "reconnect" : "provider_error", e.message);
      throw new NoClearAnswer(502, "provider_error", "the provider did not give a clear answer; try again");
    }
  }

  async overview(): Promise<PublishOverview> {
    const all = await this.connections();
    const used = [...new Set(all.map((c) => c.provider))].map((id) => this.opts.providers.get(id)).filter((p) => p !== undefined);
    return {
      connections: all.map(({ name, provider, source }) => ({ name, provider, source, available: this.opts.providers.has(provider) })),
      providers: used.map(providerView),
    };
  }

  async accounts(name: string): Promise<ProviderAccounts> {
    const { connection, provider } = await this.connection(name);
    return this.ask(connection, ProviderAccounts, (ctx) => provider.listAccounts(ctx));
  }

  // --------------------------------------------------------- project reading ----

  async project({ abs, dp }: ProjectRef, piece?: string, errors = new Map<string, PublishError>()): Promise<ProjectPublishResponse> {
    // before the records: one that stops being prepared meanwhile is already among them
    const preparing = [...this.preparing].filter((p) => p.project === abs && (!piece || p.piece === piece)).map((p) => p.requestId);
    const projectReal = await fsp.realpath(abs);
    const [settings, { records, foreign, links, unreadable }, connections] = await Promise.all([readSettings(projectReal), this.readAll(projectReal), this.connections()]);
    const usable = (id: string) => this.usable(connections, id);
    const here = (r: { piece: string }) => !piece || r.piece === piece;
    const shown = records.filter(here);
    const waits = shown.filter((r) => usable(r.connectionId) && this.canAsk(r)).map((r) => this.every(r));
    return {
      path: dp.path,
      settings: settings && { ...settings, available: usable(settings.connectionId) },
      publications: [
        ...shown.map((r) => {
          const e = errors.get(r.id);
          return { ...this.view(r, !usable(r.connectionId)), ...(e ? { refreshError: { code: e.code, message: e.message } } : {}) };
        }),
        ...foreign.filter(here).map(foreignView),
      ].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      linked: links.filter(here),
      preparing: [...new Set(preparing)],
      unreadable,
      refreshAfter: waits.length ? Math.max(1, Math.ceil(Math.min(...waits) / 1000)) : null,
    };
  }

  private usable(connections: Connection[], id: string): boolean {
    return connections.some((c) => c.id === id && this.opts.providers.has(c.provider));
  }

  private view(rec: Publication, connectionMissing = false): PublicationView {
    const { sender: _s, idempotencyKey: _k, rev: _v, missingSince: _m, targets, ...rest } = rec;
    const provider = this.opts.providers.get(rec.provider);
    const sending = this.isSending(rec);
    const busy = this.maybeSending(rec);
    return {
      ...rest,
      targets: targets.map(({ sends: _n, ...t }) => ({ ...t, state: t.state === "checking" && sending ? "sending" : t.state, canRetry: t.state === "failed" && !busy && !connectionMissing, canClose: t.state === "checking" && !busy })),
      canCancel: !connectionMissing && !busy && !!provider?.cancel && !!rec.ref && targets.some((t) => t.state === "scheduled"),
      foreign: false,
      connectionMissing,
      unverifiable: !sending && !rec.ref && !!provider && !provider.find && targets.some((t) => t.state === "checking"),
    };
  }

  /** Is this server sending it? Once its result is on disk (no `sender`) it is not. */
  private isSending(rec: Publication): boolean {
    return rec.sender?.id === this.self && this.sending.has(rec.id);
  }

  /** Is this server sending it, or may another one be? Another one counts until its deadline: it cannot be known to be dead. */
  private maybeSending(rec: Publication): boolean {
    return this.isSending(rec) || (!!rec.sender && rec.sender.id !== this.self && this.now() < Date.parse(rec.sender.until));
  }

  /** `ms`: the deadline of what it is about to do. */
  private sender(ms: number): NonNullable<Publication["sender"]> {
    return { id: this.self, at: new Date(this.now()).toISOString(), until: new Date(this.now() + ms + this.timing.settleMs).toISOString() };
  }

  private refuseWhileSending(rec: Publication): void {
    if (!this.maybeSending(rec)) return;
    const retryAfter = Math.max(1, Math.ceil((Date.parse(rec.sender!.until) - this.now()) / 1000));
    throw new PublishError(409, "still_sending", "Frameback is sending part of this publication, or was when it stopped: try again in a moment", { retryAfter });
  }

  /** Is there something to ask the provider about this publication? (Also while it is being sent: the page wants the news.) */
  private canAsk(rec: Publication): boolean {
    const within = (since: string | undefined | null, ms: number) => !since || this.now() - Date.parse(since) < ms;
    const worthAsking = (t: PublicationTarget) => {
      if (unconfirmed(t)) return within(t.unconfirmedSince, DOUBT_MS);
      if (closed(t)) return within(t.closedByOwner?.at, DOUBT_MS);
      return open(t) || (t.state === "published" && !t.url && within(rec.updatedAt, LINK_MS));
    };
    if (!rec.targets.some(worthAsking)) return false;
    return this.isSending(rec) || !!rec.ref || !!this.opts.providers.get(rec.provider)?.find;
  }

  private every(rec: Publication): number {
    const left = rec.targets.filter(open);
    if (!left.length) return this.timing.scheduledEveryMs; // only what the owner closed, or a link to come
    if (left.every(unconfirmed)) return Math.min(this.timing.scheduledEveryMs, this.timing.everyMs * 12);
    const later = left.every((t) => t.state === "scheduled") && !!rec.when && Date.parse(rec.when) > this.now();
    return later ? Math.max(this.timing.everyMs, Math.min(this.timing.scheduledEveryMs, Date.parse(rec.when!) - this.now())) : this.timing.everyMs;
  }

  // ----------------------------------------------------------------- writing ----

  private async locked<T>(projectReal: string, fn: () => Promise<T>): Promise<T> {
    return withLock((await plainDir(projectReal, FRAMEBACK_DIR, true))!, fn);
  }

  /** The publications and the linked posts of a project. */
  private async readAll(projectReal: string): Promise<Records & { unreadable: string[] }> {
    const [own, linked] = await Promise.all([readRecords(projectReal, this.signer), readLinks(projectReal, this.signer)]);
    const links = [...linked.records.map((l) => ({ ...l, foreign: false })), ...linked.foreign.map(foreignLink)].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { records: own.records, foreign: own.foreign, links, unreadable: [...own.unreadable, ...linked.unreadable] };
  }

  /** Every record, or a refusal: one that cannot be read could be this same video. */
  private async allRecords(projectReal: string): Promise<Records> {
    const { unreadable, ...all } = await this.readAll(projectReal);
    if (unreadable.length) throw new PublishError(409, "unreadable_record", `a publication record cannot be read (${unreadable[0]}): it could be this same video, so nothing is sent`);
    return all;
  }

  /** Changes a record under the lock; answers what is on disk. */
  private async update(projectReal: string, id: string, change: (rec: Publication) => void | Promise<void>): Promise<Publication> {
    return this.locked(projectReal, async () => {
      const rec = await readRecord(projectReal, this.signer, id);
      const before = JSON.stringify(rec);
      await change(rec);
      for (const t of rec.targets) t.unconfirmedSince = unconfirmed(t) ? t.unconfirmedSince ?? new Date(this.now()).toISOString() : null;
      if (JSON.stringify(rec) === before) return rec;
      rec.rev++;
      rec.updatedAt = new Date(this.now()).toISOString();
      await writeRecord(projectReal, this.signer, rec);
      return rec;
    });
  }

  async saveSettings({ abs, dp }: ProjectRef, next: Omit<PublishSettings, "connectionId">, confirmChange = false): Promise<ProjectPublishResponse> {
    const { connection } = await this.connection(next.connection);
    const projectReal = await fsp.realpath(abs);
    await this.locked(projectReal, async () => {
      const old = await readSettings(projectReal);
      if (old && !confirmChange && (old.connectionId !== connection.id || old.profile !== next.profile))
        throw new PublishError(409, "confirm_change", "this project already publishes with another connection or profile: confirm the change", { connection: old.connection, profile: old.profile });
      await writeSettings(projectReal, { connection: connection.name, connectionId: connection.id, profile: next.profile, accounts: next.accounts });
    });
    return this.project({ abs, dp });
  }

  // ---------------------------------------------------------------- checking ----

  private async plan({ abs, dp }: ProjectRef, draft: PublishDraft): Promise<Plan> {
    const { connection, provider } = await this.connection(draft.connection);
    const projectReal = await fsp.realpath(abs);
    const settings = await readSettings(projectReal);
    if (settings?.connectionId !== connection.id) throw new PublishError(409, "no_connection", "choose the connection of this project first", { connection: settings?.connection ?? null });
    const video = await openApproved(abs, dp, draft.piece, "video", this.hashes);
    let cover: ApprovedFile | null = null;
    const close = async () => {
      await video.close();
      await cover?.close();
    };
    try {
      if (draft.cover?.kind === "image") cover = await openApproved(abs, dp, draft.piece, draft.cover.artifact, this.hashes);
      const accounts = await this.ask(connection, ProviderAccounts, (ctx) => provider.listAccounts(ctx));
      const info = await probeVideo(video.abs);
      const when = draft.when && new Date(draft.when).toISOString();
      const outgoing: OutgoingPublication = {
        video,
        duration: info?.duration ?? null,
        cover: draft.cover?.kind === "frame" ? { kind: "frame", at: draft.cover.at } : cover && { kind: "image", file: cover },
        when,
        profile: settings.profile,
        targets: draft.targets.flatMap((t) => {
          const network = accounts.accounts.find((a) => a.id === t.account)?.network;
          return network ? [{ ...t, network }] : [];
        }),
      };
      const problems = localProblems({ draft, settings, accounts, capabilities: provider.capabilities(), video: { size: video.size, duration: info?.duration ?? null }, now: this.now() });
      const known = await this.readAll(projectReal);
      const chosen: Account[] = accounts.accounts.filter((a) => draft.targets.some((t) => t.account === a.id)).map((a) => ({ id: a.id, name: a.name, network: a.network, connectionId: connection.id }));
      const duplicates = duplicatesOf(known, draft.piece, video.sha256, chosen);
      for (const a of chosen) {
        const d = duplicates.filter((x) => x.account === a.id);
        if (d.length) problems.push({ account: a.id, code: "duplicate", message: d.every((x) => x.linked) ? "this piece may be already published on this account, with a post made elsewhere: publishing it needs a separate confirmation" : `this same video ${d.some((x) => x.certain) ? "is" : "may be"} already published, on its way or in doubt on this account: publishing it again needs a separate confirmation`, blocking: false });
        const others = [...known.records, ...known.foreign].filter((r) => r.piece === draft.piece && r.video.sha256 !== video.sha256).flatMap((r) => r.targets.filter((x) => mayBeSame(r, x, a)));
        if (others.some(open)) problems.push({ account: a.id, code: "other_version_in_progress", message: "another version of this piece is scheduled, on its way or in doubt on this account: both may be published", blocking: false });
        if (others.some((x) => x.state === "published")) problems.push({ account: a.id, code: "earlier_version", message: "an earlier version of this piece is already published on this account and stays there", blocking: false });
      }
      if (provider.validate && !problems.some((p) => p.blocking)) problems.push(...(await this.ask(connection, z.array(PublishProblem).max(100), (ctx) => provider.validate!(ctx, outgoing))));
      return {
        accounts: chosen,
        connection,
        provider,
        outgoing,
        video,
        cover,
        close,
        check: {
          ok: !problems.some((p) => p.blocking),
          problems,
          duplicates,
          connection: connection.name,
          provider: provider.id,
          publicUpload: provider.capabilities().publicUpload,
          video: { file: video.rel, from: video.from, sha256: video.sha256, size: video.size, approvedAt: video.approvedAt },
          cover: draft.cover?.kind === "frame" ? { kind: "frame", at: draft.cover.at } : cover && { kind: "image", artifact: (draft.cover as { artifact: string }).artifact, file: cover.rel, sha256: cover.sha256, size: cover.size },
          when,
          accounts: accounts.accounts.filter((a) => draft.targets.some((t) => t.account === a.id)),
        },
      };
    } catch (e) {
      await close();
      throw e;
    }
  }

  async validate(project: ProjectRef, draft: PublishDraft): Promise<PublishCheck> {
    const plan = await this.plan(project, draft);
    await plan.close();
    return plan.check;
  }

  // -------------------------------------------------------------- publishing ----

  private repeated(records: Publication[], req: PublishRequest): Publication | null {
    const rec = records.find((r) => r.requestId === req.requestId);
    if (!rec) return null;
    const coverOf = (c: Publication["cover"] | PublishDraft["cover"]) => c && (c.kind === "frame" ? c.at : [c.artifact, c.sha256]);
    const same = (p: Pick<Publication | PublishRequest, "piece" | "connection" | "cover" | "allowDuplicates"> & { targets: PublishDraft["targets"] }, sha: string, when: string | null) =>
      JSON.stringify([p.piece, p.connection, sha, when, coverOf(p.cover), p.targets.map((t) => [t.account, t.text, t.title ?? null, t.options, t.collaborators ?? [], t.userTags ?? []]), p.allowDuplicates.map((d) => [d.account, d.publication])]);
    if (same(rec, rec.video.sha256, rec.when) !== same(req, req.sha256, req.when && new Date(req.when).toISOString()))
      throw new PublishError(409, "request_reused", "this confirmation was already used for another publication");
    return rec;
  }

  /** Saves the intent and starts sending. `created: false`: this confirmation had already been received. */
  async publish(project: ProjectRef, req: PublishRequest, by: "local" | "owner", retry: { id: string; account: string; sends: number } | null = null): Promise<{ publication: PublicationView; created: boolean }> {
    const here = { project: project.abs, piece: req.piece, requestId: req.requestId };
    this.preparing.add(here);
    try {
      return await this.take(project, req, by, retry);
    } finally {
      this.preparing.delete(here);
    }
  }

  private async take(project: ProjectRef, req: PublishRequest, by: "local" | "owner", retry: { id: string; account: string; sends: number } | null): Promise<{ publication: PublicationView; created: boolean }> {
    const projectReal = await fsp.realpath(project.abs);
    const before = this.repeated((await readRecords(projectReal, this.signer)).records, req);
    if (before) return { publication: this.view(before), created: false };

    const plan = await this.plan(project, req);
    let handedOver = false;
    try {
      const { check, video, cover } = plan;
      if (req.sha256 !== video.sha256 || (req.cover?.kind === "image" && req.cover.sha256 !== cover?.sha256))
        throw new PublishError(409, "final_changed", "the final is not the one you confirmed: check it again");
      if (!check.ok) throw new PublishError(422, "problems", "fix these problems first", { problems: check.problems });

      const result = await this.locked(projectReal, async () => {
        const all = await this.allRecords(projectReal);
        const { records } = all;
        const again = this.repeated(records, req);
        if (again) return { rec: again, created: false };
        if (retry) stillFailed(records.find((r) => r.id === retry.id), retry.account, retry.sends); // another retry or a refresh may have been first
        // the publication being retried went to its other networks on purpose: they are not duplicates of this one
        refuseDuplicates(duplicatesOf({ ...all, records: records.filter((r) => r.id !== retry?.id) }, req.piece, video.sha256, plan.accounts), req.allowDuplicates);
        const settings = await readSettings(projectReal);
        await this.assertConnection(plan.connection.id);
        if (settings?.connectionId !== plan.connection.id || settings.profile !== plan.outgoing.profile) throw new PublishError(409, "no_connection", "the connection of this project changed meanwhile: check it again");
        // still the approved one, and not reopened meanwhile (approving and reopening take this same lock)
        for (const [file, artifact] of [[video, "video"], [cover, req.cover?.kind === "image" ? req.cover.artifact : null]] as const) {
          if (!file || !artifact) continue;
          const now = await openApproved(project.abs, project.dp, req.piece, artifact, this.hashes, true);
          await now.close();
          if (now.sha256 !== file.sha256) throw new PublishError(409, "final_changed", "the final changed meanwhile: check it again");
        }
        if (check.when && Date.parse(check.when) <= this.now())
          throw new PublishError(422, "problems", "fix these problems first", { problems: [{ account: null, code: "past_date", message: "the date has already passed", blocking: true }] });
        const at = new Date(this.now()).toISOString();
        const rec: Publication = {
          schemaVersion: 1,
          id: `pub-${randomBytes(12).toString("hex")}`,
          requestId: req.requestId,
          createdAt: at,
          updatedAt: at,
          by,
          piece: req.piece,
          connection: plan.connection.name,
          connectionId: plan.connection.id,
          provider: plan.provider.id,
          video: check.video,
          cover: check.cover,
          when: check.when,
          idempotencyKey: randomUUID(),
          ref: null,
          rev: 1,
          sender: this.sender(this.timing.sendMs),
          missingSince: null,
          retryOf: retry?.id ?? null,
          allowDuplicates: req.allowDuplicates,
          targets: req.targets.map((t) => {
            const a = check.accounts.find((x) => x.id === t.account)!;
            return { ...t, network: a.network, accountName: a.name, state: "checking", sends: 1, url: null, error: null, unconfirmedSince: null, closedByOwner: null };
          }),
        };
        if (!retry) await writeSettings(projectReal, { ...settings, accounts: req.targets.map((t) => t.account) });
        this.sending.add(rec.id);
        try {
          await writeRecord(projectReal, this.signer, rec);
        } catch (e) {
          this.sending.delete(rec.id);
          throw e;
        }
        return { rec, created: true };
      });
      if (result.created) {
        handedOver = true;
        void this.send(projectReal, result.rec, plan);
        void this.noteFeatures(project, result.rec, plan.outgoing.duration);
      }
      return { publication: this.view(result.rec), created: result.created };
    } finally {
      if (!handedOver) await plan.close();
    }
  }

  /** For the history of results (BL-152): what it is like as it goes out. Apart from the sending, which is already on its way. Never throws. */
  private async noteFeatures(project: ProjectRef, rec: Publication, duration: number | null): Promise<void> {
    try {
      await this.history.note(historyOf(project.dp.path, rec, await featuresOf(project, rec, this.now(), "publishing", duration)));
    } catch (e) {
      this.history.warn(`note ${rec.id}`, `what publication ${rec.id} is like could not be noted in the history of results (${(e as NodeJS.ErrnoException).code ?? "refused"}); publishing goes on`);
    }
  }

  /** The only caller of `provider.publish`, once per record. Never throws. */
  private async send(projectReal: string, rec: Publication, plan: Plan): Promise<void> {
    let finish: (r: Publication) => void;
    try {
      const result = await askProvider(plan.connection.key, ProviderResult, this.timing.sendMs, (ctx) => plan.provider.publish(ctx, plan.outgoing, rec.idempotencyKey));
      finish = (r) => void applyAnswer(r, rec, result, true);
    } catch (e) {
      // only ProviderError is certain that nothing went out, also when the file changed
      if (e instanceof ProviderError && (plan.video.changed || plan.cover?.changed)) finish = (r) => failSend(r, rec, { code: "file_changed", message: "the final changed while it was being uploaded; nothing was published" });
      else if (e instanceof ProviderError) finish = (r) => failSend(r, rec, { code: e.code, message: e.message });
      else finish = () => undefined; // unknown: it stays in `checking` until the provider says
    }
    await this.finish(projectReal, rec, finish);
    await plan.close();
  }

  /** Saves how the sending that `started` announced ended; it closes that sending, not one that began later. */
  private async finish(projectReal: string, started: Publication, change: (rec: Publication) => void): Promise<void> {
    const { id, sender } = started;
    try {
      await this.update(projectReal, id, (r) => {
        change(r);
        if (r.sender?.id === sender?.id && r.sender?.at === sender?.at) r.sender = null;
      });
    } catch (e) {
      // the record still says `checking`: the next refresh asks the provider
      process.stderr.write(`frameback: the result of publication ${id} could not be saved (${(e as NodeJS.ErrnoException).code ?? (e as Error).name})\n`);
    } finally {
      this.sending.delete(id);
    }
  }

  // ---------------------------------------------------- after it was sent ----

  private async ownConnection(rec: Publication): Promise<{ connection: Connection; provider: PublishProvider }> {
    const connection = (await this.connections()).find((c) => c.id === rec.connectionId);
    if (!connection) throw new PublishError(409, "no_connection", `the connection '${rec.connection}' this was sent with is gone, or was made again with another key: look at the provider`);
    return this.connection(connection.name);
  }

  /** Asks the provider how `rec` is and saves the answer. `rec` back unchanged when it cannot be asked. */
  private async consult(projectReal: string, rec: Publication): Promise<Publication> {
    const { connection, provider } = await this.ownConnection(rec);
    const at = this.now();
    let answer: ProviderResult | null;
    if (rec.ref) {
      const ref = rec.ref;
      answer = await this.ask(connection, ProviderResult, (ctx) => provider.status(ctx, ref));
    } else if (provider.find) answer = await this.ask(connection, ProviderResult.nullable(), (ctx) => provider.find!(ctx, rec.idempotencyKey));
    else return rec;
    return this.learn(projectReal, rec, answer, at);
  }

  /** Saves an answer to a question made at `at` about `asked`: "it did not go out" is believed the second time. */
  private learn(projectReal: string, asked: Publication, answer: ProviderResult | null, at: number): Promise<Publication> {
    return this.update(projectReal, asked.id, (r) => {
      const busy = this.maybeSending(r);
      const since = asked.missingSince;
      const sure = applyAnswer(r, asked, answer, !busy && !!since && since === r.missingSince && at - Date.parse(since) >= this.timing.settleMs);
      r.missingSince = sure || busy ? null : r.missingSince ?? new Date(this.now()).toISOString();
      if (!r.targets.some((t) => t.state === "checking")) r.sender = null; // whoever was sending it, it arrived
    });
  }

  async refresh(project: ProjectRef): Promise<ProjectPublishResponse> {
    const projectReal = await fsp.realpath(project.abs);
    const errors = new Map<string, PublishError>();
    await Promise.all(
      (await readRecords(projectReal, this.signer)).records.map(async (rec) => {
        if (!this.canAsk(rec) || this.isSending(rec)) return;
        const last = this.asked.get(rec.id);
        if (last !== undefined && this.now() - last < this.every(rec)) return;
        this.asked.set(rec.id, this.now());
        await this.inTurn(() => this.consult(projectReal, rec)).catch((e) => {
          if (!(e instanceof PublishError)) throw e;
          errors.set(rec.id, e);
        });
      }),
    );
    return this.project(project, undefined, errors);
  }

  /**
   * For the lists (dashboard, Review), which never wait for a provider: what had a date that passed and is still not known to be
   * out is asked about in the background, each publication every 5 minutes at most. Nothing else is. `confirming` says so in `seen`.
   */
  confirmDue({ abs }: ProjectRef, seen: ProjectPublishResponse): ProjectPublishResponse {
    const publications = seen.publications.map((p) => {
      const due = !p.foreign && !p.connectionMissing && !!p.ref && !!p.when && Date.parse(p.when) <= this.now() && p.targets.some((t) => t.state === "scheduled" || t.state === "publishing");
      if (!due) {
        if (!p.foreign) this.confirming.delete(p.id);
        return p;
      }
      const state = this.confirming.get(p.id) ?? { since: new Date(this.now()).toISOString(), asking: false };
      this.confirming.set(p.id, state);
      if (!state.asking && this.now() - (this.asked.get(p.id) ?? -Infinity) >= CONFIRM_EVERY_MS) {
        state.asking = true;
        this.asked.set(p.id, this.now());
        void this.inTurn(async () => {
          const projectReal = await fsp.realpath(abs);
          const rec = await readRecord(projectReal, this.signer, p.id);
          if (this.canAsk(rec) && !this.isSending(rec)) await this.consult(projectReal, rec);
        }).catch(() => undefined).finally(() => { state.asking = false; }); // no answer: still unconfirmed, and asked again later
      }
      return { ...p, confirming: { ...state } };
    });
    return { ...seen, publications };
  }

  // ------------------------------------- how it is doing, and posts made elsewhere ----

  /** What is out of a project and can be asked about: its publications and its linked posts, if this Frameback signed them. */
  private async followed(projectReal: string) {
    const { records, links } = await this.readAll(projectReal);
    return [
      ...records.map((r) => ({ ...r, publishedAt: null, targets: r.targets.filter((t) => t.state === "published") })).filter((r) => r.targets.length),
      ...links.filter((l) => !l.foreign),
    ].flatMap(({ id, piece, connectionId, ref, publishedAt, targets }) => (ref ? [{ id, piece, connectionId, ref, publishedAt, targets }] : []));
  }

  /**
   * The numbers of many projects at once, one entry per project, piece and network, out of what is already known: it never
   * asks a provider. What is published and was not asked about yet comes with `numbers: null`. A project that cannot be read is left out.
   */
  async cachedMetrics(projects: ProjectRef[]): Promise<CachedMetrics[]> {
    await this.numbers.load();
    const turn = limiter(8);
    const all = await Promise.all(projects.map(({ abs, dp }) => turn(async (): Promise<CachedMetrics[]> => {
      const shown = await fsp.realpath(abs).then((real) => this.followed(real)).catch(() => []);
      return shown.flatMap(({ id, piece, connectionId, ref, publishedAt, targets }) => targets.map((t) => {
        const row = this.numbers.entry(connectionId, ref)?.rows.find((r) => r.account === t.account && r.network === t.network);
        return { project: dp.path, publication: id, piece, account: t.account, accountName: t.accountName, network: t.network, url: t.url, status: row?.status ?? "pending", at: row?.at ?? null, publishedAt: row?.publishedAt ?? publishedAt, numbers: row?.numbers ?? null };
      }));
    })));
    return all.flat();
  }

  /**
   * How everything published in the project is doing, its linked posts included: one question per connection and lot, only
   * for what is due (`MetricsCache`). Without a provider that tells, nothing. Only what this Frameback signed is asked about.
   */
  async metrics(project: ProjectRef, force = false): Promise<ProjectMetrics> {
    const projectReal = await fsp.realpath(project.abs);
    const shown = await this.followed(projectReal);
    const errors = await this.askNumbers(shown, force);
    const entries = shown.map((p) => ({ ...p, entry: this.numbers.entry(p.connectionId, p.ref) })).filter((p) => p.entry);
    const answered = entries.map((p) => p.entry!.answeredAt);
    const oldest = answered.includes(null) || !answered.length ? null : Math.min(...(answered as number[]));
    const error = errors[0];
    return {
      path: project.dp.path,
      posts: entries.flatMap(({ id, piece, targets, entry }) => targets.flatMap((t) => {
        const row = entry!.rows.find((r) => r.account === t.account && r.network === t.network);
        return row ? [{ publication: id, piece, account: t.account, network: t.network, status: row.status, at: row.at, publishedAt: row.publishedAt, numbers: row.numbers }] : [];
      })),
      checkedAt: oldest === null ? null : new Date(oldest).toISOString(),
      error: error ? { code: error.code, message: error.message } : null,
    };
  }

  /** Asks what is due of these posts, of any project: one question per connection and lot. Answers why some could not be asked. */
  private async askNumbers(shown: { connectionId: string; ref: string }[], force: boolean): Promise<PublishError[]> {
    const connections = await this.connections();
    await this.numbers.load();
    const errors = await Promise.all(connections.map(async (connection) => {
      const provider = this.opts.providers.get(connection.provider);
      const refs = shown.filter((p) => p.connectionId === connection.id).map((p) => p.ref);
      if (!provider?.metrics || !refs.length) return null;
      return this.numbers.read({ connectionId: connection.id, refs, ask: (lot) => this.ask(connection, PostMetrics, (ctx) => provider.metrics!(ctx, lot)) }, force);
    }));
    return errors.filter((e) => e !== null);
  }

  /**
   * For the Performance view: asks in the background for the numbers of these projects that are missing or older than half an
   * hour, with the rules of `metrics`. Whoever asks meanwhile shares it. `gathering` tells how it goes.
   */
  gatherMetrics(projects: ProjectRef[]): void {
    if (this.gathering.asking) return;
    this.gathering = { asking: true, error: this.gathering.error };
    const turn = limiter(8);
    void Promise.all(projects.map(({ abs }) => turn(() => fsp.realpath(abs).then((real) => this.followed(real)).catch(() => []))))
      .then((all) => this.askNumbers(all.flat(), false))
      .then((errors) => { this.gathering = { asking: false, error: errors[0]?.message ?? null }; },
        (e) => { this.gathering = { asking: false, error: e instanceof PublishError ? e.message : "the numbers could not be read" }; });
  }

  /** Is there a connection whose provider tells how a post is doing? */
  async tellsMetrics(): Promise<boolean> {
    return (await this.tellers()).size > 0;
  }

  // ------------------------------------------------- the history of results (BL-152) ----

  /** The connections that tell how a post is doing, by id. `samples`: also how it was doing. */
  async tellers(): Promise<Map<string, { samples: boolean }>> {
    return new Map((await this.connections().catch(() => [])).flatMap((c) => {
      const provider = this.opts.providers.get(c.provider);
      return provider?.metrics ? [[c.id, { samples: !!provider.samples }] as const] : [];
    }));
  }

  /** What this Frameback published and linked in a project, as its records say. */
  async signed(project: ProjectRef): Promise<{ records: Publication[]; links: LinkedPost[] }> {
    const { records, links } = await this.readAll(await fsp.realpath(project.abs));
    return { records, links: links.filter((l) => !l.foreign) };
  }

  /** The last answer about these posts, asking first about what is due (`MetricsCache`). */
  async latest(posts: { connectionId: string; ref: string }[]): Promise<MetricsCache["entry"]> {
    await this.askNumbers(posts, false);
    return (connectionId, ref) => this.numbers.entry(connectionId, ref);
  }

  async samples(connectionId: string, ref: string, between: { from: Date; to: Date }): Promise<PostSamples> {
    const connection = (await this.connections()).find((c) => c.id === connectionId);
    const provider = connection && this.opts.providers.get(connection.provider);
    if (!connection || !provider?.samples) throw new PublishError(409, "not_supported", "this provider does not tell past numbers");
    const answer = await this.numbers.inTurn(connectionId, () => this.ask(connection, PostSamples, (ctx) => provider.samples!(ctx, ref, between)));
    this.numbers.answered(connectionId);
    return answer;
  }

  /** `MetricsCache.refuses` */
  refuses(connectionId: string, ref: string): boolean {
    return this.numbers.refuses(connectionId, ref);
  }

  /** What is kept of the posts of a piece. It asks nothing, so it is there also when the connection is not. */
  async pieceHistory(project: ProjectRef, piece: string): Promise<PieceHistory> {
    const [{ records, links }, stopped] = await Promise.all([this.signed(project), this.history.stopped()]);
    const out: PieceHistory = { path: project.dp.path, piece, posts: [], unreadable: [] };
    for (const { id } of [...records, ...links].filter((r) => r.piece === piece)) {
      const rec = await this.history.read(id).catch(() => undefined);
      if (rec) out.posts.push({ publication: id, targets: rec.targets.map((t) => historyView(t, this.now(), stopped(id, t, this.now()))) });
      else if (rec === undefined) out.unreadable.push(id);
    }
    return out;
  }

  /** Everything that is kept, of every project. The length of the texts and their hashtags come from the signed records that are still there. */
  async exportHistory(projects: ProjectRef[]): Promise<string> {
    const turn = limiter(8);
    const [all, stopped, signed] = await Promise.all([this.history.all(), this.history.stopped(), Promise.all(projects.map((p) => turn(() => this.signed(p).catch(() => ({ records: [] })))))]);
    const sent = new Map(signed.flatMap((s) => s.records).map((r) => [r.id, r.targets]));
    return historyCsv({ ...all, now: this.now(), stopped, sentTo: (id, t) => sent.get(id)?.find((x) => x.account === t.account && x.network === t.network) });
  }

  /** The latest posts of the project's profile, as the provider tells them now. */
  private async recent(projectReal: string): Promise<{ connection: Connection; posts: LinkablePosts["posts"] }> {
    const settings = await readSettings(projectReal);
    const connection = settings && (await this.connections()).find((c) => c.id === settings.connectionId);
    if (!connection) throw new PublishError(409, "no_connection", "choose the connection of this project first");
    const { provider } = await this.connection(connection.name);
    if (!provider.recentPosts) throw new PublishError(409, "not_supported", "this provider cannot list the posts made elsewhere");
    const [{ posts }, { accounts }] = await Promise.all([
      this.ask(connection, RecentPosts, (ctx) => provider.recentPosts!(ctx, settings.profile)),
      this.ask(connection, ProviderAccounts, (ctx) => provider.listAccounts(ctx)),
    ]);
    const mine = accounts.filter((a) => !settings.profile || a.profile === settings.profile);
    return {
      connection,
      posts: posts.flatMap((p) => {
        const targets = p.targets.flatMap((t) => {
          const account = mine.find((a) => a.id === t.account && a.network === t.network);
          return account ? [{ ...t, accountName: account.name }] : [];
        });
        return targets.length ? [{ ...p, targets }] : [];
      }),
    };
  }

  /** Is that post already in the project, published by Frameback or linked? */
  private static has({ records, links }: Records, connectionId: string, ref: string): boolean {
    return [...records, ...links.filter((l) => !l.foreign)].some((r) => r.connectionId === connectionId && r.ref === ref);
  }

  async linkable(project: ProjectRef): Promise<LinkablePosts> {
    const projectReal = await fsp.realpath(project.abs);
    const { connection, posts } = await this.recent(projectReal);
    const all = await this.readAll(projectReal);
    return { connection: connection.name, posts: posts.filter((p) => !Publisher.has(all, connection.id, p.ref)) };
  }

  /** "This post is of this piece." What is saved is what the provider says of it, asked again now; the page only names it. */
  async link(project: ProjectRef, piece: string, ref: string, by: "local" | "owner", acknowledgeOtherPiece = false): Promise<LinkedPostView> {
    const projectReal = await fsp.realpath(project.abs);
    const refuseRepeated = (all: Records, id: string) => {
      if (Publisher.has(all, id, ref)) throw new PublishError(409, "already_linked", "this project already follows that post");
    };
    const { connection, posts } = await this.recent(projectReal);
    refuseRepeated(await this.readAll(projectReal), connection.id);
    const post = posts.find((p) => p.ref === ref);
    if (!post) throw new PublishError(404, "post_not_found", "the provider does not list that post among the latest ones of this project's accounts");
    const others = acknowledgeOtherPiece ? [] : await this.otherPieces(project, projectReal, connection, piece, ref);
    if (others.length) throw new PublishError(409, "other_piece", `the file of that post is the approved video of ${others.join(", ")}`, { pieces: others });
    return this.locked(projectReal, async () => {
      const all = await this.readAll(projectReal);
      refuseRepeated(all, connection.id);
      await this.assertConnection(connection.id);
      // linked before and unlinked: the same id, so that its history goes on, also in another piece (BL-152)
      const before = await this.history.ofPost(project.dp.path, connection.id, ref).catch(() => null);
      const again = before && !all.links.some((l) => l.id === before.id) ? before.id : null;
      const link: LinkedPost = {
        schemaVersion: 1,
        id: again ?? `lnk-${randomBytes(12).toString("hex")}`,
        createdAt: new Date(this.now()).toISOString(),
        by,
        piece,
        connection: connection.name,
        connectionId: connection.id,
        provider: connection.provider,
        ref,
        publishedAt: post.publishedAt,
        targets: post.targets,
      };
      await writeLink(projectReal, this.signer, link);
      if (again && before!.piece !== piece)
        await featuresOf(project, link, this.now(), "later").then((f) => this.history.move(again, piece, f)).catch(() => undefined); // the next round does it
      return { ...link, foreign: false };
    });
  }

  /**
   * BL-157: the other pieces whose approved video has the very name and size of the post's file. Empty when it may be of
   * `piece` too, and whenever it is not known: not told by the provider, or it cannot be asked or compared. It never stops a link.
   */
  private async otherPieces(project: ProjectRef, projectReal: string, connection: Connection, piece: string, ref: string): Promise<string[]> {
    try {
      const { provider } = await this.connection(connection.name);
      const file = provider.postFile ? await this.ask(connection, PostFile, (ctx) => provider.postFile!(ctx, ref)) : null;
      if (!file) return [];
      const same = (await approvedVideos(projectReal, project.dp)).filter((v) => v.size === file.size && v.names.includes(file.name)).map((v) => v.piece);
      return same.includes(piece) ? [] : same;
    } catch {
      return [];
    }
  }

  /** Stops following it here. Nothing changes at the provider nor on the networks. */
  async unlink(project: ProjectRef, id: string): Promise<ProjectPublishResponse> {
    const projectReal = await fsp.realpath(project.abs);
    if (!(await this.locked(projectReal, () => removeLink(projectReal, id)))) throw new PublishError(404, "not_found", "no such linked post in this project");
    return this.project(project);
  }

  async cancel(project: ProjectRef, id: string): Promise<PublicationView> {
    const projectReal = await fsp.realpath(project.abs);
    const { connection, provider } = await this.ownConnection(await readRecord(projectReal, this.signer, id));
    const rec = await readRecord(projectReal, this.signer, id); // the connections may have taken a while
    if (!provider.cancel) throw new PublishError(409, "not_supported", "this provider cannot cancel: do it at the provider");
    this.refuseWhileSending(rec);
    const ref = rec.ref;
    if (!ref || !rec.targets.some((t) => t.state === "scheduled")) throw new PublishError(409, "not_scheduled", "nothing is scheduled in this publication");
    const at = this.now();
    const result = await this.ask(connection, ProviderResult, (ctx) => provider.cancel!(ctx, ref, rec.idempotencyKey));
    return this.view(await this.learn(projectReal, rec, result, at));
  }

  /**
   * "I looked, and it did not go out": the owner closes one network in doubt. The provider is asked first, and later too.
   * Not while a server may still be sending it.
   */
  async close(project: ProjectRef, id: string, account: string, by: "local" | "owner"): Promise<PublicationView> {
    const projectReal = await fsp.realpath(project.abs);
    let rec = await readRecord(projectReal, this.signer, id);
    const sends = rec.targets.find((t) => t.account === account)?.sends; // the owner speaks of this send
    const doubtful = (r: Publication) => r.targets.find((t) => t.account === account && t.state === "checking" && t.sends === sends);
    const assertOpen = (r: Publication) => {
      if (!doubtful(r)) throw new PublishError(409, "not_in_doubt", "this network is not in doubt: look at its state");
      this.refuseWhileSending(r);
    };
    assertOpen(rec);
    rec = await this.consult(projectReal, rec).catch((e) => {
      if (!(e instanceof PublishError)) throw e;
      return rec; // it cannot be asked: that is when the owner's word is needed
    });
    if (!doubtful(rec)) return this.view(rec);
    return this.view(await this.update(projectReal, id, (r) => {
      assertOpen(r);
      const t = doubtful(r)!;
      const said = t.error ? ` (the provider had said: ${t.error.message})` : "";
      Object.assign(t, { state: "failed", error: { code: "closed_by_owner", message: `the owner looked and it had not gone out${said}`.slice(0, 500) }, closedByOwner: { at: new Date(this.now()).toISOString(), by } });
    }));
  }

  /** What `piece` has scheduled, or may have: for whoever reopens its final. Never throws. */
  async scheduledOf(project: ProjectRef, piece: string): Promise<ScheduledOfPiece> {
    try {
      const { records, foreign, unreadable } = await readRecords(await fsp.realpath(project.abs), this.signer);
      // the records say it; the connections only whether it can be cancelled from here
      const connections = await this.opts.connections.all({ known: true }).catch(() => []);
      const publications = [...records.map((r) => this.view(r, !this.usable(connections, r.connectionId))), ...foreign.map(foreignView)].filter((p) => p.piece === piece);
      return { publications: publications.filter((p) => p.targets.some((t) => t.state === "scheduled" || (!!p.when && (t.state === "checking" || t.state === "sending")))), complete: !unreadable.length };
    } catch {
      return { publications: [], complete: false };
    }
  }

  /**
   * Sends again ONE failed network: in place when the provider can, else as a new publication with that network only.
   * `when` as in a publication; left out, it keeps the original date, and if that has passed the person must say.
   * `allow`: duplicates accepted now, on top of the ones accepted for this publication.
   */
  async retry(project: ProjectRef, id: string, account: string, by: "local" | "owner", when?: string | null, allow: AllowDuplicates = []): Promise<PublicationView> {
    const projectReal = await fsp.realpath(project.abs);
    let rec = await readRecord(projectReal, this.signer, id);
    const { sends } = stillFailed(rec, account);
    this.refuseWhileSending(rec);
    const { connection, provider } = await this.ownConnection(rec);
    rec = await this.consult(projectReal, rec); // it may have gone out after all
    const target = rec.targets.find((t) => t.account === account)!;
    if (target.state !== "failed") return this.view(rec);

    const allowDuplicates = [...rec.allowDuplicates.filter((d) => d.account === account), ...allow];
    const date = rec.when;
    const isOverdue = () => !!date && Date.parse(date) <= this.now();
    const askDate = () => {
      if (when === undefined && isOverdue()) throw new PublishError(409, "choose_date", "the date of this publication has passed: choose now or another date", { when: date });
    };
    askDate();
    // the provider repeats what it has: another date needs a new publication
    const inPlace = !!provider.retry && !!rec.ref && (when === undefined || (when === null && (isOverdue() || !date)));
    if (!inPlace) {
      const { network: _n, accountName: _a, state: _s, url: _u, error: _e, closedByOwner: _c, unconfirmedSince: _us, sends: _n2, droppedCollaborators: _d, ...content } = target;
      const cover = rec.cover?.kind === "image" ? { kind: "image" as const, artifact: rec.cover.artifact as "cover-9x16", sha256: rec.cover.sha256 } : rec.cover;
      const req: PublishRequest = { path: project.dp.path, piece: rec.piece, connection: rec.connection, cover, when: when === undefined ? rec.when : when, targets: [content], sha256: rec.video.sha256, requestId: randomUUID(), confirm: true, allowDuplicates };
      return (await this.publish(project, req, by, { id, account, sends })).publication;
    }

    const assertFinal = async (cachedOnly: boolean) => {
      const final = await openApproved(project.abs, project.dp, rec.piece, "video", this.hashes, cachedOnly);
      await final.close();
      if (final.sha256 !== rec.video.sha256) throw new PublishError(409, "final_changed", "another version is the final now: publish that one instead");
    };
    await assertFinal(false); // hashes it outside the lock
    const ref = rec.ref!;
    let sent = false;
    const started = await this.update(projectReal, id, async (r) => {
      const t = stillFailed(r, account, sends); // another click, device or answer may have been first
      this.refuseWhileSending(r);
      const all = await this.allRecords(projectReal);
      const again: Account = { id: account, name: target.accountName, network: target.network, connectionId: rec.connectionId };
      refuseDuplicates(duplicatesOf({ ...all, records: all.records.filter((x) => x.id !== id) }, rec.piece, rec.video.sha256, [again]), allowDuplicates);
      await this.assertConnection(r.connectionId);
      await assertFinal(true);
      askDate();
      r.allowDuplicates = [...r.allowDuplicates.filter((d) => d.account !== account), ...allowDuplicates];
      Object.assign(t, { state: "checking", error: null, sends: t.sends + 1 });
      r.sender = this.sender(this.timing.askMs);
      r.missingSince = null;
      this.sending.add(id);
      sent = true;
    }).catch((e) => {
      if (sent) this.sending.delete(id);
      throw e;
    });
    let finish: (r: Publication) => void = () => undefined;
    try {
      const result = await askProvider(connection.key, ProviderResult, this.timing.askMs, (ctx) => provider.retry!(ctx, ref, account, started.idempotencyKey));
      finish = (r) => void applyAnswer(r, started, result, false); // a "failed" here may be the old one: the next refreshes confirm it
    } catch (e) {
      if (e instanceof ProviderError) finish = (r) => failSend(r, started, { code: e.code, message: e.message }, account);
    }
    await this.finish(projectReal, started, finish);
    return this.view(await readRecord(projectReal, this.signer, id));
  }
}
