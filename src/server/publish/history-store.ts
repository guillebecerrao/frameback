/**
 * Where the history of results is kept (BL-152, PROTOCOL §10.11.2): `$FRAMEBACK_HOME/publish-history/<id>.json`, one small private
 * file (0600 in a 0700 folder) per publication or linked post. Nothing is ever dropped from it: a reading is only added, what it
 * was like when it went out is written once, and a file that cannot be read is left as it is.
 *
 * `claims.json` there tells every server that shares the folder what is being asked about and when to try again. It holds no
 * history: damaged or lost, it starts again.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { HISTORY_ID, HistoryRecord, isNewReading, pastLastMark, type HistoryFeatures, type HistoryReading, type HistoryTarget } from "../../core/index.js";
import { assertPrivateHome, tightenPrivate, withFileLock, writePrivateJson } from "../home-file.js";

export const HISTORY_DIR = "publish-history";
export const CLAIMS_FILE = "claims.json";
const MAX_FILE_BYTES = 4 * 1024 * 1024;

const HOUR = 3_600_000;
/** A claim lasts this: whoever made it may have died. Also the shortest wait, as long as the provider's answers are kept. */
const CLAIM_MS = HOUR / 2;
const LONGEST_WAIT = 24 * HOUR;
/** past the last mark: answers without newer numbers after which it is left alone */
const GIVE_UP = 8;

const Claim = z.object({
  /** nobody asks before */
  next: z.number(),
  tries: z.number().int(),
  /** answers without a new reading, past the last mark */
  answers: z.number().int(),
  /** of a post: the latest mark looked for in what the provider keeps, and when */
  looked: z.number().optional(),
  lookedAt: z.number().optional(),
});
const Claims = z.object({ version: z.literal(1), claims: z.record(z.string(), Claim) });
type Claims = z.infer<typeof Claims>["claims"];
/** `done`: nothing to wait for · `nothing`: past the last mark, it answered without a new reading · `early`: the same, before it · `failed`: it could not be asked */
export type Outcome = "done" | "nothing" | "early" | "failed";

/** Is the wait over? One longer than any there is: the clock was set back. */
export const mayAsk = (c: Claims[string] | undefined, now: number) => !c || c.next <= now || c.next > now + LONGEST_WAIT;
/** Up to which mark the provider was asked for what it kept. A search of a date to come was made with a wrong clock: it does not count. */
export const lookedUpTo = (c: Claims[string] | undefined, now: number) => ((c?.lookedAt ?? 0) > now ? 0 : c?.looked ?? 0);

/** The file is there and is not a history that this version can read. */
export class UnreadableHistory extends Error {}

type Where = Pick<HistoryTarget, "account" | "network">;
export const claimKey = (id: string, t: Where) => `${id} ${t.network} ${t.account}`;
export const sameTarget = (a: Where) => (b: Where) => a.account === b.account && a.network === b.network;

export class HistoryStore {
  private readonly dir: string;
  private readonly claimsFile: string;
  private readonly warned = new Set<string>();

  /** `root`: the projects; nothing is kept when the folder is inside them */
  constructor(private readonly home: string, private readonly root?: string) {
    this.dir = path.join(home, HISTORY_DIR);
    this.claimsFile = path.join(this.dir, CLAIMS_FILE);
  }

  /** A line in the log, once for each thing while the server runs. */
  warn(about: string, text: string): void {
    if (this.warned.has(about)) return;
    this.warned.add(about);
    process.stderr.write(`frameback: ${text}\n`);
  }

  private file(id: string): string {
    if (!HISTORY_ID.test(id)) throw new Error("not the id of a publication");
    return path.join(this.dir, `${id}.json`);
  }

  /** null: there is none. Throws `UnreadableHistory`. */
  async read(id: string): Promise<HistoryRecord | null> {
    const file = this.file(id);
    try {
      await tightenPrivate(file);
      const st = await fs.stat(file);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) throw new Error("not a small plain file");
      const rec = HistoryRecord.parse(JSON.parse(await fs.readFile(file, "utf8")));
      if (rec.id !== id) throw new Error("name and id differ");
      return rec;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
      this.warn(id, `the history of results ${HISTORY_DIR}/${id}.json cannot be read: it is left as it is, and nothing is added to it`);
      throw new UnreadableHistory(id);
    }
  }

  /** Everything there is, also of projects, posts and connections that are gone. */
  async all(): Promise<{ records: HistoryRecord[]; unreadable: string[] }> {
    const names = await fs.readdir(this.dir).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    const records: HistoryRecord[] = [];
    const unreadable: string[] = [];
    for (const id of names.filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -5)).filter((n) => HISTORY_ID.test(n)).sort()) {
      const rec = await this.read(id).catch(() => undefined);
      if (rec) records.push(rec);
      else if (rec === undefined) unreadable.push(id);
    }
    return { records, unreadable };
  }

  /** `fn` gets what is on disk now and answers what to save, or null to leave it. */
  private async change(id: string, fn: (rec: HistoryRecord | null) => HistoryRecord | null): Promise<void> {
    await assertPrivateHome(this.home, this.root);
    const file = this.file(id);
    await withFileLock(file, async () => {
      const next = fn(await this.read(id));
      if (!next) return;
      await writePrivateJson(file, HistoryRecord.parse(next));
      await tightenPrivate(file); // the folder too, if it was there more open
    });
  }

  /** What it was like when it went out: the first that is written stays. Later only a network that was not there, or what was not known of one, is added. */
  async note(rec: HistoryRecord): Promise<void> {
    await this.change(rec.id, (old) => {
      if (!old) return rec;
      let changed = false;
      for (const t of rec.targets) {
        const was = old.targets.find(sameTarget(t));
        if (!was) old.targets.push(t);
        else if (was.publishedAt === null && t.publishedAt !== null) was.publishedAt = t.publishedAt;
        else if (was.collaborators.dropped === null && t.collaborators.dropped !== null) was.collaborators.dropped = t.collaborators.dropped;
        else continue;
        changed = true;
      }
      return changed ? old : null;
    });
  }

  /** The history of a post that was linked in that project before, whatever its piece; null = none. */
  async ofPost(project: string, connectionId: string, ref: string): Promise<HistoryRecord | null> {
    return (await this.all()).records.find((r) => r.kind === "linked" && r.project === project && r.connectionId === connectionId && r.ref === ref) ?? null;
  }

  /** A linked post was of another piece: its readings go along, and what it was like is said again, because the tags were of the piece it is not. */
  async move(id: string, piece: string, features: HistoryFeatures): Promise<void> {
    await this.change(id, (rec) => (rec && rec.kind === "linked" && rec.piece !== piece ? { ...rec, piece, features } : null));
  }

  /**
   * Adds the readings that still are new now that nobody else writes; how many. `since`: what the days are counted from while it
   * is not known when it went out.
   */
  async add(id: string, where: Where, { publishedAt, since, readings }: { publishedAt: string | null; since: number; readings: HistoryReading[] }): Promise<number> {
    let added = 0;
    await this.change(id, (rec) => {
      const t = rec?.targets.find(sameTarget(where));
      if (!rec || !t) return null;
      const learnt = t.publishedAt === null && publishedAt !== null;
      if (learnt) t.publishedAt = publishedAt;
      for (const r of readings) {
        if (!isNewReading(t.readings, t.publishedAt === null ? since : Date.parse(t.publishedAt), r.at)) continue;
        t.readings.push(r);
        added++;
      }
      return learnt || added ? rec : null;
    });
    return added;
  }

  // ------------------------------------------------------------------ claims ----

  async claims(): Promise<Claims> {
    try {
      const st = await fs.lstat(this.claimsFile);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return {};
      return Claims.parse(JSON.parse(await fs.readFile(this.claimsFile, "utf8"))).claims;
    } catch {
      return {};
    }
  }

  private async changeClaims<T>(fn: (claims: Claims) => T): Promise<T> {
    await assertPrivateHome(this.home, this.root);
    return withFileLock(this.claimsFile, async () => {
      const claims = await this.claims();
      const result = fn(claims);
      await writePrivateJson(this.claimsFile, { version: 1, claims } satisfies z.infer<typeof Claims>);
      return result;
    });
  }

  /** Those that nobody is asking about and whose wait is over: from now on they are the caller's, for `CLAIM_MS`. */
  async claim(due: { key: string; /** past the last mark: it may have been left alone */ last: boolean }[], now: number): Promise<Set<string>> {
    const free = (claims: Claims) => due.filter(({ key, last }) => {
      const c = claims[key];
      return mayAsk(c, now) && !(last && (c?.answers ?? 0) >= GIVE_UP);
    });
    if (!free(await this.claims()).length) return new Set(); // the usual: nothing to write
    return this.changeClaims((claims) => {
      const mine = free(claims);
      for (const { key } of mine) claims[key] = { ...(claims[key] ?? { tries: 0, answers: 0 }), next: now + CLAIM_MS };
      return new Set(mine.map((x) => x.key));
    });
  }

  /** The waits double up to `longest`. */
  async settle(outcomes: ReadonlyMap<string, Outcome>, now: number, longest = LONGEST_WAIT): Promise<void> {
    if (!outcomes.size) return;
    await this.changeClaims((claims) => {
      for (const [key, outcome] of outcomes) {
        const { tries, answers } = claims[key] ?? { tries: 0, answers: 0 };
        if (outcome === "done") delete claims[key];
        else claims[key] = { ...claims[key], tries: tries + 1, answers: outcome === "early" ? 0 : answers + (outcome === "nothing" ? 1 : 0), next: now + Math.min(CLAIM_MS * 2 ** Math.min(tries, 10), longest) };
      }
    });
  }

  /** What the provider keeps of this post was looked through, up to that mark. */
  async looked(id: string, mark: number, now: number): Promise<void> {
    await this.changeClaims((claims) => { claims[id] = { next: now, tries: 0, answers: 0, looked: mark, lookedAt: now }; });
  }

  /** For the view: is it past the last mark, and left alone? */
  async stopped(): Promise<(id: string, t: HistoryTarget, now: number) => boolean> {
    const claims = await this.claims();
    return (id, t, now) => t.publishedAt !== null && pastLastMark(Date.parse(t.publishedAt), now) && (claims[claimKey(id, t)]?.answers ?? 0) >= GIVE_UP;
  }
}
