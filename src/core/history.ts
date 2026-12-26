/**
 * The history of results of what is published (BL-152, PROTOCOL §10.11.2): the record kept per publication or linked post, and
 * the rules of its readings. A record only holds facts (dates and numbers); which mark a reading stands for, whether it is late
 * and which marks were missed is worked out from them here. Pure.
 */
import { z } from "zod";
import { CONNECTION_ID, LINKED_POST_ID, PUBLICATION_ID, PUBLISH_NETWORKS, SavedDate, type PostNumbers, type PublicationTarget, type PublishNetwork } from "./publish.js";

/** days after it went out on each network */
export const HISTORY_MARKS = [1, 3, 7, 28] as const;
export type HistoryMark = (typeof HISTORY_MARKS)[number];
export const LAST_MARK = 28;
/** The latest mark that passes `test`, or null. */
const latestMark = (test: (m: HistoryMark) => boolean): HistoryMark | null => [...HISTORY_MARKS].reverse().find(test) ?? null;
export const DAY_MS = 86_400_000;
/** The provider reads the numbers from time to time: within this of its mark, a reading is on time. */
export const LATE_MS = 6 * 3_600_000;

// Everything is loose and nothing is corrected on reading: what a later version added is written back as it was, and a value
// that is not valid makes the whole file unreadable (left as it is), never a null that would replace it.
const Count = z.number().int().nonnegative().nullable();
const Reading = z.looseObject({
  /** when the provider read the numbers from the network */
  at: SavedDate,
  /** when Frameback got them */
  askedAt: SavedDate,
  /** `recovered`: got afterwards, from the past readings that the provider keeps */
  source: z.enum(["live", "recovered"]),
  numbers: z.looseObject({ views: Count, likes: Count, comments: Count, shares: Count, saves: Count, averageWatch: z.number().nonnegative().nullable() }),
});
export type HistoryReading = z.infer<typeof Reading>;

/** `by` null: nobody said anything, so it is not known. `owner` with no values: the owner says that none applies. */
const Tags = z.looseObject({ values: z.array(z.string()), by: z.enum(["agent", "owner"]).nullable() });

/** What it was like when it went out. null = unknown. Written once. */
const Features = z.looseObject({
  notedAt: SavedDate,
  /** `later`: noted after it was sent. The tags and the time zone are then the ones of that day; the rest comes from the signed record */
  noted: z.enum(["publishing", "later"]),
  /** null: they could not be read */
  tags: z.looseObject({ topic: Tags, format: Tags, style: Tags }).nullable(),
  /** exact, in seconds */
  duration: z.number().nonnegative().nullable(),
  sha256: z.string().nullable(),
  /** `image`: its own approved cover · `frame`: a frame of the video, at that second · `none`: the network chose */
  cover: z.looseObject({ kind: z.enum(["image", "frame", "none"]), at: z.number().nullable() }).nullable(),
  /** the date it was scheduled for; null = sent at once, or not known. Never taken for the real one (`publishedAt`) */
  scheduledFor: SavedDate.nullable(),
  /** where day of the week and hour are told, by the computer that noted it */
  timeZone: z.string(),
});
export type HistoryFeatures = z.infer<typeof Features>;

const Target = z.looseObject({
  account: z.string(),
  accountName: z.string(),
  network: z.enum(PUBLISH_NETWORKS),
  /** when it really went out on this network, as the provider tells it; null = not known (yet) */
  publishedAt: SavedDate.nullable(),
  visibility: z.string().nullable(),
  /** how many, never who. `dropped`: taken out by the network, known once it is out */
  collaborators: z.looseObject({ sent: Count, dropped: Count }),
  /** only added to */
  readings: z.array(Reading),
});
export type HistoryTarget = z.infer<typeof Target>;

export const HISTORY_ID = new RegExp(`${PUBLICATION_ID.source}|${LINKED_POST_ID.source}`);

/** `$FRAMEBACK_HOME/publish-history/<id>.json` */
export const HistoryRecord = z.looseObject({
  version: z.literal(1),
  /** of the publication or the linked post */
  id: z.string().regex(HISTORY_ID),
  kind: z.enum(["published", "linked"]),
  project: z.string(),
  piece: z.string(),
  connection: z.string(),
  connectionId: z.string().regex(CONNECTION_ID),
  provider: z.string(),
  /** a linked post, at the provider: linked again, also to another piece, it goes on with this history. null = a publication */
  ref: z.string().nullable(),
  features: Features,
  targets: z.array(Target).min(1),
});
export type HistoryRecord = z.infer<typeof HistoryRecord>;

// ------------------------------------------------------------------- rules ----

/** Whole days between `since` and `at`. */
const dayOf = (at: string | number, since: number): number => Math.floor(((typeof at === "string" ? Date.parse(at) : at) - since) / DAY_MS);

const onTime = (at: string | number, since: number, mark: HistoryMark): boolean => {
  const after = (typeof at === "string" ? Date.parse(at) : at) - since - mark * DAY_MS;
  return after >= 0 && after <= LATE_MS;
};

/**
 * Would numbers of the date `at` be one more reading? One per day of age at most, from the first whole day to the 28th; of 28
 * days or more, only one that is earlier than what there is. One on time for a mark that has none is always welcome, also
 * when that day has a late one: it was recovered afterwards. The marks are whole days, so numbers from before a mark are of
 * an earlier day and do not reach it.
 */
export function isNewReading(readings: readonly { at: string }[], since: number, at: string | number): boolean {
  const day = dayOf(at, since);
  if (HISTORY_MARKS.some((m) => onTime(at, since, m) && !readings.some((r) => onTime(r.at, since, m)))) return true;
  return day >= 1 && readings.every((r) => {
    const other = dayOf(r.at, since);
    return other !== day && !(day >= LAST_MARK && other >= LAST_MARK && other < day);
  });
}

/** Is it time to ask how it is doing? Not once there is a reading of 28 days or more. */
export const isDue = (readings: readonly { at: string }[], since: number, now: number): boolean =>
  readings.every((r) => dayOf(r.at, since) < LAST_MARK) && isNewReading(readings, since, now);

export const pastLastMark = (since: number, now: number): boolean => dayOf(now, since) >= LAST_MARK;

/** The latest mark that went by without a reading on time: what the provider kept may have it. null = none. */
export function unreadMark({ publishedAt, readings }: Pick<HistoryTarget, "publishedAt" | "readings">, now: number): HistoryMark | null {
  if (publishedAt === null) return null;
  const since = Date.parse(publishedAt);
  return latestMark((m) => now - since > m * DAY_MS + LATE_MS && !readings.some((r) => onTime(r.at, since, m)));
}

// -------------------------------------------------------------------- view ----

export interface HistoryReadingView {
  at: string;
  askedAt: string;
  /** days, with decimals, from going out to the date of the numbers; null = it is not known when it went out */
  age: number | null;
  /** the mark it stands for; null = a day in between, or nothing can be said */
  mark: HistoryMark | null;
  /** well after its mark */
  late: boolean;
  recovered: boolean;
  numbers: PostNumbers;
}
/** `waiting`: its day came and there is no reading yet, but there may still be */
export interface HistoryMarkView { day: HistoryMark; state: "taken" | "missed" | "waiting" | "upcoming" }
export interface HistoryTargetView {
  account: string;
  network: PublishNetwork;
  publishedAt: string | null;
  /** oldest first */
  readings: HistoryReadingView[];
  /** none when it is not known when it went out */
  marks: HistoryMarkView[];
}

/** GET /api/project/publish/history */
export interface PieceHistory {
  path: string;
  piece: string;
  posts: { publication: string; targets: HistoryTargetView[] }[];
  /** ids whose file cannot be read: it was left as it is, and nothing is added to it */
  unreadable: string[];
}

/** `stopped`: nobody will ask about it again. */
export function historyView(t: HistoryTarget, now: number, stopped = false): HistoryTargetView {
  const since = t.publishedAt === null ? null : Date.parse(t.publishedAt);
  const taken = new Set<number>();
  const readings = [...t.readings].sort((a, b) => a.at.localeCompare(b.at)).map((r): HistoryReadingView => {
    const { views, likes, comments, shares, saves, averageWatch } = r.numbers;
    const age = since === null ? null : (Date.parse(r.at) - since) / DAY_MS;
    const reached = age === null ? null : latestMark((m) => m <= age);
    const mark = reached === null || taken.has(reached) ? null : reached;
    if (mark !== null) taken.add(mark);
    return { at: r.at, askedAt: r.askedAt, age, mark, late: mark !== null && (age! - mark) * DAY_MS > LATE_MS, recovered: r.source === "recovered", numbers: { views, likes, comments, shares, saves, averageWatch } };
  });
  const marks = since === null ? [] : HISTORY_MARKS.map((day, i): HistoryMarkView => {
    if (taken.has(day)) return { day, state: "taken" };
    const next = HISTORY_MARKS[i + 1];
    if (next === undefined ? stopped : now - since >= next * DAY_MS) return { day, state: "missed" };
    return { day, state: now - since >= day * DAY_MS ? "waiting" : "upcoming" };
  });
  return { account: t.account, network: t.network, publishedAt: t.publishedAt, readings, marks };
}

// ------------------------------------------------------------------ export ----

/** Day of the week and hour on the clock of `timeZone`. */
export function clockOf(iso: string, timeZone: string): { weekday: string; hour: number } | null {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "long", hour: "2-digit", hourCycle: "h23" }).formatToParts(Date.parse(iso));
    const of = (type: string) => parts.find((p) => p.type === type)!.value;
    return { weekday: of("weekday"), hour: Number(of("hour")) };
  } catch {
    return null; // a zone this computer does not know
  }
}

/** Each hashtag once, as written. */
export const hashtagsOf = (text: string): string[] => [...new Set(text.match(/(?<![\p{L}\p{N}_&])#[\p{L}\p{M}\p{N}_]+/gu) ?? [])];

/**
 * One cell. Text that a spreadsheet would run as a formula gets an apostrophe in front, also in the middle of the text: a sheet
 * that splits by semicolon or tab makes a cell of what follows one.
 */
function cell(v: string | number | null): string {
  if (v === null) return "";
  if (typeof v === "number") return String(v);
  const safe = (/^\s*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]|^[\t\r\n]/.test(v) ? `'${v}` : v).replace(/([;\t\r\n](?:[^\S;\t\r\n]|")*)(?=[=+\-@\uFF1D\uFF0B\uFF0D\uFF20])/g, "$1'");
  return /[",;\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

const COLUMNS = [
  "publication", "origin", "project", "piece", "network", "account", "account_id", "connection", "connection_id",
  "published_at", "weekday", "hour", "time_zone", "scheduled_for", "duration_seconds", "video_sha256",
  "topic", "topic_by", "format", "format_by", "style", "style_by", "cover", "cover_second", "visibility", "collaborators", "collaborators_dropped",
  "text_length", "hashtag_count", "hashtags", "title_length", "characteristics_noted", "characteristics_noted_at",
  "target_day", "age_days", "late", "numbers_from", "asked_at", "reading", "views", "likes", "comments", "shares", "saves", "average_watch_seconds",
];
const NUMBERS = 6;

export interface HistoryExport {
  records: HistoryRecord[];
  unreadable: string[];
  now: number;
  stopped: (id: string, t: HistoryTarget, now: number) => boolean;
  /** what was sent, from the signed record of the project, where it stays: it is not kept twice. undefined = it is not there */
  sentTo: (id: string, t: HistoryTarget) => Pick<PublicationTarget, "text" | "title"> | undefined;
}

/**
 * One row per reading and per missed mark (`reading` = missed); what has neither is one row without numbers. An empty cell =
 * unknown, never 0. A file that cannot be read has its own row, so that nothing is missing in silence.
 */
export function historyCsv({ records, unreadable, now, stopped, sentTo }: HistoryExport): string {
  const rows: (string | number | null)[][] = [COLUMNS];
  const none = Array<null>(NUMBERS).fill(null);
  for (const r of records) {
    const f = r.features;
    const tag = (field: "topic" | "format" | "style") => {
      const t = f.tags?.[field];
      return t?.by ? [t.values.join("; ") || "(none)", t.by] : [null, null];
    };
    for (const t of r.targets) {
      const view = historyView(t, now, stopped(r.id, t, now));
      const clock = t.publishedAt && clockOf(t.publishedAt, f.timeZone);
      const sent = sentTo(r.id, t);
      const hashtags = sent && hashtagsOf(sent.text);
      const about = [
        r.id, r.kind === "linked" ? "linked by hand" : "published by Frameback", r.project, r.piece, t.network, t.accountName, t.account, r.connection, r.connectionId,
        t.publishedAt, clock ? clock.weekday : null, clock ? clock.hour : null, f.timeZone, f.scheduledFor, f.duration, f.sha256,
        ...tag("topic"), ...tag("format"), ...tag("style"), f.cover?.kind ?? null, f.cover?.at ?? null, t.visibility, t.collaborators.sent, t.collaborators.dropped,
        sent ? [...sent.text].length : null, hashtags ? hashtags.length : null, hashtags ? hashtags.join(" ") : null, sent ? [...(sent.title ?? "")].length : null, f.noted === "later" ? "afterwards" : "when publishing", f.notedAt,
      ];
      const missed = view.marks.filter((m) => m.state === "missed");
      const miss = () => rows.push([...about, missed.shift()!.day, null, null, null, null, "missed", ...none]);
      for (const x of view.readings) {
        while (missed.length && x.age !== null && missed[0].day <= x.age) miss();
        const n = x.numbers;
        rows.push([...about, x.mark, x.age === null ? null : Math.round(x.age * 1000) / 1000, x.mark === null ? null : x.late ? "yes" : "no", x.at, x.askedAt, x.recovered ? "recovered" : "taken", n.views, n.likes, n.comments, n.shares, n.saves, n.averageWatch]);
      }
      while (missed.length) miss();
      if (!view.readings.length && !view.marks.some((m) => m.state === "missed")) rows.push([...about, null, null, null, null, null, t.publishedAt ? "none yet" : "not known to be out", ...none]);
    }
  }
  for (const id of unreadable) rows.push(COLUMNS.map((c) => (c === "publication" ? id : c === "reading" ? "this history file cannot be read" : null)));
  return `\uFEFF${rows.map((r) => r.map(cell).join(",")).join("\r\n")}\r\n`;
}
