/**
 * Takes the readings of the history of results (BL-152, PROTOCOL §10.11.2) by itself, with no page open, of what this Frameback
 * published or linked in every project. Read only: it asks the provider through the cache of `MetricsCache`, with its limits, and
 * writes only in `HistoryStore`, never in a project.
 *
 * It looks at the clock every few minutes instead of waiting with long timers, which stop while the computer sleeps. Each round
 * starts from what is on disk, so a restart, a sleep or another server change nothing: what is due is asked about, once.
 */
import { promises as fsp } from "node:fs";
import {
  DAY_MS, LAST_MARK, isDue, pastLastMark, unreadMark,
  type HistoryFeatures, type HistoryReading, type HistoryRecord, type HistoryTarget, type LinkedPost, type PostNumbers, type Publication,
} from "../../core/index.js";
import { readTags } from "../tags.js";
import { RequestRefused } from "./approved.js";
import { HistoryStore, UnreadableHistory, claimKey, lookedUpTo, mayAsk, sameTarget, type Outcome } from "./history-store.js";
import type { ProjectRef, Publisher } from "./publisher.js";

const FIRST_MS = 20_000;
const EVERY_MS = 10 * 60_000;
/** While it cannot be asked (no internet), the wait does not grow past this: the marks do not wait. */
const FAILED_WAIT_MS = 2 * 3_600_000;
/** Posts per connection and round whose past is asked about, one question each. */
const LOOK_BACK = 10;
/** What the provider kept is asked for up to this many days after the last mark. */
const MARGIN_DAYS = 7;

interface Post {
  rec: HistoryRecord;
  ref: string;
  /** when it should have gone out, only to know when to ask; never shown as the real date */
  expected: number;
  /** by `claimKey`: the record still does not say that it went out, so only a date of the provider proves it */
  unproven: Set<string>;
}

// ------------------------------------------------------------ what it was like ----

/** `duration` is only known while publishing. Never throws because of the tags. */
export async function featuresOf({ abs, dp }: ProjectRef, post: Publication | LinkedPost, now: number, noted: HistoryFeatures["noted"], duration: number | null = null): Promise<HistoryFeatures> {
  const tags = await readTags(await fsp.realpath(abs), dp).then((t) => (t.unreadable ? null : t.of(post.piece)), () => null);
  const sent = "video" in post ? post : null;
  return {
    notedAt: new Date(now).toISOString(),
    noted,
    tags,
    duration,
    sha256: sent?.video.sha256 ?? null,
    cover: sent && (!sent.cover ? { kind: "none", at: null } : sent.cover.kind === "frame" ? { kind: "frame", at: sent.cover.at } : { kind: "image", at: null }),
    scheduledFor: sent?.when ?? null,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
  };
}

export function historyOf(project: string, post: Publication | LinkedPost, features: HistoryFeatures): HistoryRecord {
  const targets: HistoryTarget[] = "video" in post
    ? post.targets.map((t) => ({
        account: t.account, accountName: t.accountName, network: t.network, publishedAt: null,
        visibility: typeof t.options.visibility === "string" ? t.options.visibility : null,
        collaborators: { sent: t.collaborators?.length ?? 0, dropped: t.droppedCollaborators?.length ?? null },
        readings: [],
      }))
    : post.targets.map((t) => ({
        account: t.account, accountName: t.accountName, network: t.network,
        // the post has one date; with several networks it is not known of which one it is
        publishedAt: post.targets.length === 1 ? post.publishedAt : null,
        visibility: null, collaborators: { sent: null, dropped: null }, readings: [],
      }));
  const { id, piece, connection, connectionId, provider } = post;
  return { version: 1, id, kind: "video" in post ? "published" : "linked", project, piece, connection, connectionId, provider, ref: "video" in post ? null : post.ref, features, targets };
}

// -------------------------------------------------------------------- rounds ----

const known = (n: PostNumbers) => Object.values(n).some((v) => v !== null);

export class HistoryTask {
  private running: Promise<void> | null = null;
  private readonly store: HistoryStore;

  constructor(private readonly publisher: Publisher, private readonly projects: () => Promise<ProjectRef[]>, private readonly now: () => number = Date.now) {
    this.store = publisher.history;
  }

  /** Until `signal`. It does not keep the process alive. */
  start(signal: AbortSignal): void {
    const timers = [setTimeout(() => void this.run(signal), FIRST_MS), setInterval(() => void this.run(signal), EVERY_MS)];
    for (const t of timers) t.unref();
    signal.addEventListener("abort", () => timers.forEach((t) => clearInterval(t)), { once: true });
  }

  /** One round. Never throws; a second call while it runs shares it. */
  run(signal?: AbortSignal): Promise<void> {
    return (this.running ??= this.round(signal)
      .catch((e) => this.store.warn("round", `the history of results could not be updated (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); it is tried again`))
      .finally(() => { this.running = null; }));
  }

  private async round(signal?: AbortSignal): Promise<void> {
    const tells = await this.publisher.tellers();
    if (!tells.size) return;
    const posts: Post[] = [];
    for (const project of await this.projects()) {
      if (signal?.aborted) return;
      for (const post of await this.postsOf(project, tells).catch(() => [])) posts.push(post); // one project never stops the others
    }
    await this.takeReadings(posts, signal);
    for (const [connectionId, { samples }] of tells) if (samples && !signal?.aborted) await this.lookBack(posts.filter((p) => p.rec.connectionId === connectionId), connectionId, signal);
  }

  /** What is out of a project, with its history as it is on disk: it begins here for what has none. */
  private async postsOf(project: ProjectRef, tells: ReadonlyMap<string, unknown>): Promise<Post[]> {
    const { records, links } = await this.publisher.signed(project);
    const out: Post[] = [];
    for (const post of [...records, ...links]) {
      if (!post.ref || !tells.has(post.connectionId)) continue;
      const expected = Date.parse("video" in post ? post.when ?? post.createdAt : post.publishedAt ?? post.createdAt);
      const unproven = new Set<string>();
      let seen: Publication | LinkedPost = post;
      if ("video" in post) {
        // nobody may have looked since its date: the record says "scheduled" until somebody does
        const targets = post.targets.filter((t) => t.state === "published" || (expected <= this.now() && (t.state === "scheduled" || t.state === "publishing" || t.state === "checking")));
        if (!targets.length) continue;
        for (const t of targets) if (t.state !== "published") unproven.add(claimKey(post.id, t));
        seen = { ...post, targets };
      }
      const rec = await this.begun(project, seen).catch((e) => {
        if (!(e instanceof UnreadableHistory)) this.store.warn(`save ${post.id}`, `the history of results of ${post.id} could not be saved (${(e as NodeJS.ErrnoException).code ?? "refused"})`);
        return null;
      });
      if (rec) out.push({ rec, ref: post.ref, expected, unproven });
    }
    return out;
  }

  private async begun({ abs, dp }: ProjectRef, post: Publication | LinkedPost): Promise<HistoryRecord | null> {
    let old = await this.store.read(post.id);
    if (old && old.piece !== post.piece) {
      await this.store.move(post.id, post.piece, await featuresOf({ abs, dp }, post, this.now(), "later"));
      old = await this.store.read(post.id);
    }
    const fresh = historyOf(dp.path, post, old?.features ?? (await featuresOf({ abs, dp }, post, this.now(), "later")));
    const complete = old && fresh.targets.every((t) => {
      const was = old.targets.find(sameTarget(t));
      return was && (was.publishedAt !== null || t.publishedAt === null) && (was.collaborators.dropped !== null || t.collaborators.dropped === null);
    });
    if (complete) return old;
    await this.store.note(fresh);
    return this.store.read(post.id);
  }

  private since = (p: Post, t: HistoryTarget) => (t.publishedAt === null ? p.expected : Date.parse(t.publishedAt));

  private due(p: Post): { p: Post; t: HistoryTarget; key: string; last: boolean }[] {
    const now = this.now();
    return p.rec.targets.filter((t) => isDue(t.readings, this.since(p, t), now)).map((t) => ({ p, t, key: claimKey(p.rec.id, t), last: pastLastMark(this.since(p, t), now) }));
  }

  /** The numbers of now, for what has no reading of today's age. */
  private async takeReadings(posts: Post[], signal?: AbortSignal): Promise<void> {
    const due = posts.flatMap((p) => this.due(p));
    const mine = await this.store.claim(due, this.now());
    if (!mine.size) return;
    const outcomes = new Map<string, Outcome>();
    const asked: typeof due = [];
    // another server may have taken them between the first look and the claim
    for (const p of new Set(due.filter((d) => mine.has(d.key)).map((d) => d.p))) {
      p.rec = (await this.store.read(p.rec.id).catch(() => null)) ?? p.rec;
      asked.push(...this.due(p).filter((d) => mine.has(d.key)));
    }
    for (const key of mine) if (!asked.some((d) => d.key === key)) outcomes.set(key, "done");
    if (signal?.aborted) return; // what was claimed is free again in a while
    const entry = await this.publisher.latest(asked.map(({ p }) => ({ connectionId: p.rec.connectionId, ref: p.ref })));
    for (const { p, t, key, last } of asked) {
      const e = entry(p.rec.connectionId, p.ref);
      if (!e?.answeredAt || e.answeredAt < e.askedAt) {
        outcomes.set(key, "failed");
        continue;
      }
      const row = e.rows.find(sameTarget(t));
      const proven = !!row && (!p.unproven.has(key) || (row.status === "ready" && row.publishedAt !== null));
      // numbers without a date could be of any day: they are not a reading
      const ready = proven && row.status === "ready" && row.at && Date.parse(row.at) <= e.answeredAt && known(row.numbers);
      const reading: HistoryReading[] = ready ? [{ at: row.at!, askedAt: new Date(e.answeredAt).toISOString(), source: "live", numbers: row.numbers }] : [];
      const added = !proven ? 0 : await this.store.add(p.rec.id, t, { publishedAt: row.publishedAt, since: p.expected, readings: reading }).catch((err) => {
        this.store.warn(`save ${p.rec.id}`, `a reading of ${p.rec.id} could not be saved (${(err as NodeJS.ErrnoException).code ?? "refused"}); it is tried again`);
        return 0;
      });
      outcomes.set(key, added ? "done" : last ? "nothing" : "early");
    }
    const failed = new Map([...outcomes].filter(([, o]) => o === "failed"));
    await this.store.settle(new Map([...outcomes].filter(([, o]) => o !== "failed")), this.now());
    await this.store.settle(failed, this.now(), FAILED_WAIT_MS);
  }

  /**
   * A mark that went by without a reading on time (the computer was off, or it was published before there was a history) may be
   * among the readings that the provider kept: real numbers with their real date. Looked for once per post, and again only
   * when a later mark is missed. A post that fails waits by itself, longer each time, and the others go on; if the connection refuses
   * them all it is not the post, and no wait grows past `FAILED_WAIT_MS`.
   */
  private async lookBack(posts: Post[], connectionId: string, signal?: AbortSignal): Promise<void> {
    const wanted = async () => {
      const claims = await this.store.claims();
      const out: { p: Post; mark: number; tries: number }[] = [];
      for (const p of posts) {
        const claim = claims[p.rec.id];
        if (!mayAsk(claim, this.now())) continue;
        const rec = await this.store.read(p.rec.id).catch(() => null);
        const mark = Math.max(0, ...(rec?.targets ?? []).map((t) => unreadMark(t, this.now()) ?? 0));
        if (rec && mark > lookedUpTo(claim, this.now())) out.push({ p: { ...p, rec }, mark, tries: claim?.tries ?? 0 });
      }
      return out.sort((a, b) => a.tries - b.tries);
    };
    const key = `samples ${connectionId}`; // one server at a time; its wait is the one of the connection
    if (!(await wanted()).length || !(await this.store.claim([{ key, last: false }], this.now())).has(key)) return;
    let outcome: "done" | "failed" = "done";
    let refused = 0;
    let answered = false;
    for (const { p, mark } of (await wanted()).slice(0, LOOK_BACK)) {
      if (signal?.aborted) break;
      const dates = p.rec.targets.flatMap((t) => (t.publishedAt === null ? [] : [Date.parse(t.publishedAt)]));
      const to = Math.min(this.now(), Math.max(...dates) + (LAST_MARK + MARGIN_DAYS) * DAY_MS);
      const answer = await this.publisher.samples(connectionId, p.ref, { from: new Date(Math.min(...dates)), to: new Date(to) }).catch((e: unknown) => e as Error);
      if (answer instanceof Error) {
        const all = answer instanceof RequestRefused && !this.publisher.refuses(connectionId, p.ref);
        await this.store.settle(new Map([[p.rec.id, "failed"]]), this.now(), all ? FAILED_WAIT_MS : undefined); // also without a clear answer: next time another goes first
        if (answer instanceof RequestRefused) {
          refused++;
          continue;
        }
        outcome = "failed"; // a limit, the key or an outage: the rest waits too
        break;
      }
      answered = true;
      const askedAt = new Date(this.now()).toISOString();
      let saved = true;
      for (const t of p.rec.targets) {
        if (t.publishedAt === null) continue;
        const readings = (answer.networks.find(sameTarget(t))?.samples ?? [])
          .flatMap((s): HistoryReading[] => (s.at && s.at <= askedAt && known(s.numbers) ? [{ at: s.at, askedAt, source: "recovered", numbers: s.numbers }] : []))
          .sort((a, b) => a.at.localeCompare(b.at)); // the first of each day stays
        saved = await this.store.add(p.rec.id, t, { publishedAt: null, since: p.expected, readings }).then(() => saved, () => false);
      }
      if (saved) await this.store.looked(p.rec.id, mark, this.now());
      else await this.store.settle(new Map([[p.rec.id, "failed"]]), this.now());
    }
    const refusesAll = refused > 1 && !answered;
    await this.store.settle(new Map([[key, refusesAll ? "failed" : outcome]]), this.now(), refusesAll ? FAILED_WAIT_MS : undefined);
  }
}
