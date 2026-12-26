/**
 * The numbers of published posts (BL-145; PROTOCOL §10.11), kept in memory and in `$FRAMEBACK_HOME/publish-metrics.json` (0600:
 * numbers, dates and ids only), to have them after a restart: never in a project nor in a signed record. A post is asked about every half hour at most, whoever looks; with `force`, every minute. After a failure the
 * last answer stays. Posts are asked in lots, one question at a time per connection, so several pages share the answer; what a
 * person asks for goes first. A lot that fails because of one post is divided until that post is alone; when lots without a post in
 * common fail one after another it is an outage, and nothing else is asked. A refusal is of the post only
 * while the connection answers about others: if it refuses them all, none waits longer each time.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { CONNECTION_ID, PostMetrics } from "../../core/index.js";
import { assertPrivateHome, tightenPrivate, withFileLock, writePrivateJson } from "../home-file.js";
import { NoClearAnswer, RequestRefused, type PublishError } from "./approved.js";
import { METRICS_LOT } from "./provider.js";

const KEEP_MS = 30 * 60_000;
const FORCE_MS = 60_000;
/** Of a post that the provider refuses, unless a person asks: the wait doubles up to this. */
const LONGEST_MS = 24 * 3_600_000;
/** Times that the lots of one reading are divided: two more questions each. What is left is asked the next time, in smaller lots. */
const DIVISIONS = 10;
const MAX_POSTS = 5000;
export const METRICS_FILE = "publish-metrics.json";
const MAX_FILE_BYTES = 2 * 1024 * 1024;

type Row = PostMetrics["posts"][number];
interface Entry {
  /** last time it was asked, with or without an answer */
  askedAt: number;
  /** last time the provider answered */
  answeredAt: number | null;
  rows: Row[];
  /** how many posts had the smallest question with this one that failed, since the last answer about it; 1: it is asked about alone */
  lot?: number;
  /** why it failed, asked about alone */
  error?: PublishError;
  /** times in a row that the provider refused it alone, while it answered about others */
  refusals?: number;
}

interface Turns { busy: boolean; waiting: { first: boolean; run: () => Promise<void> }[] }

const SavedPost = z.object({ connectionId: z.string().regex(CONNECTION_ID), ref: z.string().max(200), /** a date in milliseconds */ answeredAt: z.number().int().nonnegative().max(8.64e15), rows: PostMetrics.shape.posts });
/** Post by post: one that is not valid does not take the others along. */
const Saved = z.object({ version: z.literal(1), posts: z.array(z.unknown()).max(MAX_POSTS).transform((list) => list.flatMap((p) => SavedPost.safeParse(p).data ?? [])) });

export interface MetricsSource {
  connectionId: string;
  refs: string[];
  /** throws `PublishError` */
  ask(refs: string[]): Promise<PostMetrics>;
}

export class MetricsCache {
  private readonly entries = new Map<string, Entry>();
  private readonly turns = new Map<string, Turns>();
  private readonly errors = new Map<string, PublishError>();

  /** by connection, the posts refused since it last answered anything */
  private readonly refused = new Map<string, Set<string>>();

  private loaded: Promise<void> | null = null;

  /** `root`: the projects; nothing is saved when `file` is inside them */
  constructor(private readonly now: () => number, private readonly file: string, private readonly root?: string) {}

  /** What an earlier run left. Before `entry`; `read` does it by itself. Never throws. */
  load(): Promise<void> {
    return (this.loaded ??= this.merge());
  }

  /** Takes from the file what is newer than in memory (another server may share it). A damaged or too large file counts as none. */
  private async merge(): Promise<void> {
    try {
      await tightenPrivate(this.file);
      const st = await fs.stat(this.file);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return;
      for (const { connectionId, ref, answeredAt, rows } of Saved.parse(JSON.parse(await fs.readFile(this.file, "utf8"))).posts) {
        const mine = this.entry(connectionId, ref);
        if (answeredAt > this.now() || (mine && (mine.answeredAt ?? 0) >= answeredAt)) continue;
        this.save(`${connectionId} ${ref}`, { askedAt: Math.max(answeredAt, mine?.askedAt ?? 0), answeredAt, rows });
      }
    } catch {
      // there is none, or it cannot be used: the numbers are asked again
    }
  }

  /** Only what the provider answered, the newest that fits. Without a place to save it, it stays in memory. */
  private async store(): Promise<void> {
    try {
      await assertPrivateHome(path.dirname(this.file), this.root);
      await withFileLock(this.file, async () => {
        await this.merge();
        const posts: z.infer<typeof SavedPost>[] = [];
        let size = 100;
        for (const [key, { answeredAt, rows }] of [...this.entries].sort((a, b) => (b[1].answeredAt ?? 0) - (a[1].answeredAt ?? 0))) {
          if (answeredAt === null || answeredAt > this.now()) continue;
          const [connectionId, ref] = key.split(" ");
          const post = { connectionId, ref, answeredAt, rows };
          size += Buffer.byteLength(JSON.stringify([[post]], null, 2)) + 2; // as indented as in the file
          if (size > MAX_FILE_BYTES) break;
          posts.push(post);
        }
        await writePrivateJson(this.file, { version: 1, posts });
      });
    } catch (e) {
      process.stderr.write(`frameback: the numbers of the published posts could not be saved (${(e as NodeJS.ErrnoException).code ?? "refused"})\n`);
    }
  }

  /** A date to come was noted with a wrong clock: the numbers stay, and when they were asked for is not known. */
  entry(connectionId: string, ref: string): Entry | undefined {
    const e = this.entries.get(`${connectionId} ${ref}`);
    return e && Math.max(e.askedAt, e.answeredAt ?? 0) > this.now() ? { ...e, askedAt: 0, answeredAt: null } : e;
  }

  answered(connectionId: string): void {
    this.refused.delete(connectionId);
  }

  /** Is it because of the post? Only if the connection answers about others; if not, it may be refusing everything. */
  refuses(connectionId: string, ref: string): boolean {
    const posts = this.refused.get(connectionId) ?? new Set();
    this.refused.set(connectionId, posts.add(ref));
    return this.ofThePost(connectionId, ref);
  }

  private ofThePost(connectionId: string, ref: string): boolean {
    const own = `${connectionId} ${ref}`;
    return [...(this.refused.get(connectionId) ?? [])].every((r) => r === ref) && [...this.entries].some(([key, e]) => key !== own && key.startsWith(`${connectionId} `) && e.answeredAt !== null);
  }

  /** One question about numbers at a time per connection; the ones of the history (BL-152) too. `first`: before those that wait without it. */
  inTurn<T>(connectionId: string, fn: () => Promise<T>, first = false): Promise<T> {
    const turns = this.turns.get(connectionId) ?? { busy: false, waiting: [] };
    this.turns.set(connectionId, turns);
    return new Promise<T>((resolve, reject) => {
      const at = first ? turns.waiting.findIndex((w) => !w.first) : -1;
      turns.waiting.splice(at < 0 ? turns.waiting.length : at, 0, { first, run: () => fn().then(resolve, reject) });
      void this.go(turns);
    });
  }

  private async go(turns: Turns): Promise<void> {
    if (turns.busy) return;
    turns.busy = true;
    for (let next = turns.waiting.shift(); next; next = turns.waiting.shift()) await next.run();
    turns.busy = false;
  }

  /** Asks what is due. Answers why the last question of that connection failed, or why the one about one of these posts did, or null. */
  async read(source: MetricsSource, force: boolean): Promise<PublishError | null> {
    await this.load();
    if (await this.askDue(source, force)) await this.store();
    const own = () => source.refs.map((ref) => this.entry(source.connectionId, ref)?.error).find((e) => e);
    return this.errors.get(source.connectionId) ?? own() ?? null;
  }

  /** Did the provider answer something new? Each lot waits for its turn, so a long reading does not hold what a person asks for. */
  private async askDue({ connectionId, refs, ask }: MetricsSource, force: boolean): Promise<boolean> {
    const of = (ref: string) => this.entry(connectionId, ref);
    const isDue = (ref: string) => {
      const e = of(ref);
      const longer = e?.refusals && this.ofThePost(connectionId, ref) ? Math.min(e.refusals - 1, 10) : 0;
      const wait = force ? FORCE_MS : Math.min(KEEP_MS * 2 ** longer, LONGEST_MS);
      return !e || this.now() - e.askedAt >= wait;
    };
    const note = (ref: string, askedAt: number, news: Partial<Entry>) => this.save(`${connectionId} ${ref}`, { answeredAt: null, rows: [], ...of(ref), askedAt, ...news });
    const alone = (ref: string) => of(ref)?.lot === 1;
    /** after a failure, half of what failed */
    const size = (ref: string) => Math.ceil((of(ref)?.lot ?? 2 * METRICS_LOT) / 2);

    let answered = false;
    let divisions = DIVISIONS;
    /** the lots grow again while there are answers */
    let grow = 1;
    /** what failed last without a clear answer, with no answer since */
    let failing: string[] = [];
    const halves: string[][] = [];
    const left = await this.inTurn(connectionId, async () => [...new Set(refs)].filter(isDue).sort((a, b) => Number(alone(a)) - Number(alone(b)) || size(b) - size(a)), force);
    const next = () => {
      if (halves.length) return halves.shift()!;
      const together = left.findIndex(alone);
      return left.splice(0, alone(left[0]) ? 1 : Math.min(METRICS_LOT, size(left[0]) * grow, together < 0 ? METRICS_LOT : together));
    };
    while (halves.length || left.length) {
      await this.inTurn(connectionId, async () => {
        const lot = next().filter(isDue); // somebody may have asked meanwhile
        if (!lot.length) return;
        const askedAt = this.now();
        try {
          const { posts } = await ask(lot);
          answered = true;
          this.answered(connectionId);
          grow *= 2;
          failing = [];
          this.errors.delete(connectionId);
          for (const ref of lot) {
            const rows = posts.filter((r) => r.ref === ref);
            note(ref, askedAt, { answeredAt: askedAt, lot: undefined, error: undefined, refusals: 0, ...(rows.length ? { rows } : {}) });
          }
        } catch (e) {
          const refused = e instanceof RequestRefused;
          const unclear = e instanceof NoClearAnswer;
          const outage = unclear && failing.length > 0 && !lot.some((ref) => failing.includes(ref));
          failing = unclear ? lot : [];
          grow = 1;
          const ofThese = (refused || unclear) && !outage;
          if (ofThese && lot.length > 1 && divisions > 0) {
            divisions--;
            const half = Math.ceil(lot.length / 2);
            halves.push(lot.slice(0, half), lot.slice(half)); // both halves before the quarters: an outage shows in three questions
            return;
          }
          const single = lot.length === 1 ? { error: e as PublishError, refusals: refused && this.refuses(connectionId, lot[0]) ? (of(lot[0])?.refusals ?? 0) + 1 : 0 } : {};
          for (const ref of lot) note(ref, askedAt, { lot: lot.length, ...single });
          if (ofThese && (divisions > 0 || answered)) return void this.errors.delete(connectionId);
          // of the connection, or everything fails: the rest would too
          this.errors.set(connectionId, e as PublishError);
          for (const h of halves.splice(0)) for (const ref of h) note(ref, askedAt, { lot: 2 * h.length });
          for (const ref of left.splice(0)) note(ref, askedAt, {});
        }
      }, force);
    }
    return answered;
  }

  private save(key: string, entry: Entry): void {
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > MAX_POSTS) this.entries.delete(this.entries.keys().next().value!);
  }
}
