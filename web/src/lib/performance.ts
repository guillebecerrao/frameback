/**
 * EP-010 (BL-150): how the published videos do, to compare projects, networks and tags. What keeps the numbers honest:
 * a median per video beside every total, never one number for two networks except the total views, how many videos are behind
 * each number, nothing ranked with fewer than `ENOUGH` of them, and a number nobody has is not a zero. Pure.
 */
import type { BoardMetric, BoardPiece, BoardResponse } from "@core/board";
import { PUBLISH_NETWORKS, type PublishNetwork } from "@core/publish";
import { TAG_FIELDS } from "@core/tags";
import { TAG_LABEL, matchesFilters, pieceKey, type DashFilters } from "./dashboard";
import { networkName } from "./publishTo";

/** Videos needed behind a number to compare it. */
export const ENOUGH = 3;

export const MEASURES = ["views", "likes", "comments", "shares", "saves", "averageWatch"] as const;
export type Measure = (typeof MEASURES)[number];
export const MEASURE_LABEL: Record<Measure, string> = { views: "Views", likes: "Likes", comments: "Comments", shares: "Shares", saves: "Saves", averageWatch: "Average watch time" };

export const GROUPINGS = ["topic", "format", "style", "project", "network"] as const;
export type Grouping = (typeof GROUPINGS)[number];
export const GROUPING_LABEL: Record<Grouping, string> = { ...TAG_LABEL, project: "Project", network: "Network" };

/** One video on one network. Posted there more than once, its counts add up. */
export interface Result {
  piece: BoardPiece;
  network: PublishNetwork;
  numbers: Record<Measure, number | null>;
  /** null = nobody knows when it went out */
  publishedAt: string | null;
}

const sum = (xs: (number | null)[]): number | null => { const known = xs.filter((x) => x !== null); return known.length ? known.reduce((a, b) => a + b, 0) : null; };

export function resultsOf(data: BoardResponse, f: DashFilters): Result[] {
  const pieces = new Map(data.pieces.filter((p) => matchesFilters(p, f)).map((p) => [pieceKey(p), p]));
  const groups = new Map<string, BoardMetric[]>();
  for (const m of data.metrics ?? []) {
    const key = pieceKey({ project: m.project, id: m.piece });
    if (!pieces.has(key) || (f.network && m.network !== f.network)) continue;
    const k = `${key}\n${m.network}`;
    groups.set(k, [...(groups.get(k) ?? []), m]);
  }
  return [...groups.values()].map((posts) => {
    const piece = pieces.get(pieceKey({ project: posts[0].project, id: posts[0].piece }))!;
    const sent = (m: BoardMetric) => m.publishedAt ?? piece.publications.filter((p) => p.id === m.publication).map((p) => p.when ?? p.createdAt)[0] ?? null;
    const count = (k: Measure) => sum(posts.map((p) => p.numbers?.[k] ?? null));
    return {
      piece,
      network: posts[0].network,
      // a time watched does not add up: with several posts there is no single one
      numbers: { views: count("views"), likes: count("likes"), comments: count("comments"), shares: count("shares"), saves: count("saves"), averageWatch: posts.length === 1 ? posts[0].numbers?.averageWatch ?? null : null },
      publishedAt: posts.map(sent).filter((x) => x !== null).sort()[0] ?? null,
    };
  });
}

export function median(xs: readonly number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export interface Stat {
  /** videos published, with or without this number */
  videos: number;
  /** videos behind the median and the total */
  known: number;
  median: number | null;
  /** null also when adding it up means nothing */
  total: number | null;
  /** median of the days they have been out */
  days: number | null;
  /** too few videos to compare */
  few: boolean;
}

/** Of results of ONE network: a median over several would mix things that are not counted alike. */
export function statOf(results: readonly Result[], measure: Measure, now: number): Stat {
  const known = results.filter((r) => r.numbers[measure] !== null);
  const values = known.map((r) => r.numbers[measure]!);
  return {
    videos: results.length,
    known: known.length,
    median: median(values),
    total: measure === "averageWatch" ? null : sum(values),
    days: median(known.filter((r) => r.publishedAt).map((r) => Math.max(0, now - Date.parse(r.publishedAt!)) / 86_400_000)),
    few: known.length < ENOUGH,
  };
}

export interface Group extends Stat { key: string; label: string }
export interface Panel { network: PublishNetwork | null; groups: Group[] }

function keysOf(r: Result, by: Grouping, names: ReadonlyMap<string, string>): [string, string][] {
  if (by === "project") return [[r.piece.project, names.get(r.piece.project) ?? r.piece.project]];
  if (by === "network") return [[r.network, networkName(r.network)]];
  const values = r.piece.tags[by].values;
  return values.length ? values.map((v) => [v, v]) : [["", `No ${TAG_LABEL[by].toLowerCase()} yet`]];
}

/** Those with enough videos by their median; the rest after them, by name: their order says nothing. */
const order = (a: Group, b: Group) => Number(a.few) - Number(b.few) || (a.few ? a.label.localeCompare(b.label) : b.median! - a.median! || a.label.localeCompare(b.label));

/** A panel per network, or one alone (`network: null`) when the networks are what is compared. */
export function compare(results: readonly Result[], by: Grouping, measure: Measure, now: number, projects: BoardResponse["projects"]): Panel[] {
  const names = new Map(projects.map((p) => [p.path, p.name]));
  const panel = (network: PublishNetwork | null, mine: readonly Result[]): Panel => {
    const found = new Map<string, { label: string; results: Result[] }>();
    for (const r of mine) for (const [key, label] of keysOf(r, by, names)) {
      const g = found.get(key) ?? { label, results: [] };
      g.results.push(r);
      found.set(key, g);
    }
    return { network, groups: [...found].map(([key, g]) => ({ key, label: g.label, ...statOf(g.results, measure, now) })).sort(order) };
  };
  if (by === "network") return results.length ? [panel(null, results)] : [];
  return PUBLISH_NETWORKS.map((n) => panel(n, results.filter((r) => r.network === n))).filter((p) => p.groups.length > 0);
}

/** The one number that adds up networks. `videos`: different videos, those with a known count among them in `known`. */
export function totalViews(results: readonly Result[]): { total: number | null; videos: number; known: number } {
  const distinct = (rs: readonly Result[]) => new Set(rs.map((r) => pieceKey(r.piece))).size;
  const known = results.filter((r) => r.numbers.views !== null);
  return { total: sum(known.map((r) => r.numbers.views)), videos: distinct(results), known: distinct(known) };
}

// ------------------------------------------------------------------- words ----

const whole = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const short = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
export const compact = (n: number): string => (n < 10_000 ? whole.format(n) : short.format(n));
export const valueText = (n: number | null, measure: Measure): string => (n === null ? "No data" : measure === "averageWatch" ? `${n.toFixed(1)} s` : whole.format(n));

const videos = (n: number) => `${n} ${n === 1 ? "video" : "videos"}`;
/** "5 videos", or "3 of 5 videos" when the number of some is not known. */
export const behind = (s: { videos: number; known: number }): string => (s.known === s.videos ? videos(s.videos) : `${s.known} of ${videos(s.videos)} with data`);
export const daysText = (days: number | null): string | null => (days === null ? null : days < 1 ? "out less than a day" : `out ${Math.round(days)} ${Math.round(days) === 1 ? "day" : "days"}`);
export const statText = (s: Stat): string => [behind(s), s.total === null ? null : `${compact(s.total)} in total`, daysText(s.days)].filter(Boolean).join(" · ");

/** When the oldest of the numbers was read from its network. */
export const oldestRead = (data: BoardResponse): string | null => (data.metrics ?? []).flatMap((m) => (m.numbers && m.at ? [m.at] : [])).sort()[0] ?? null;

/** Views of a card: what is known, by network, and over how many of those it is published on. */
export function viewsOf(data: BoardResponse, piece: BoardPiece): { total: number | null; by: Map<PublishNetwork, number | null> } | null {
  if (!data.metrics) return null;
  const mine = data.metrics.filter((m) => m.project === piece.project && m.piece === piece.id);
  const by = new Map([...new Set(mine.map((m) => m.network))].map((n) => [n, sum(mine.filter((m) => m.network === n).map((m) => m.numbers?.views ?? null))]));
  return mine.length ? { total: sum([...by.values()]), by } : null;
}

/** Without a choice it compares by the first kind of tag in use; while nothing has tags, by network. */
export const performanceFilters = (q: URLSearchParams, results: readonly Result[]): { by: Grouping; measure: Measure } => ({
  by: GROUPINGS.find((g) => g === q.get("by")) ?? TAG_FIELDS.find((f) => results.some((r) => r.piece.tags[f].values.length)) ?? "network",
  measure: MEASURES.find((m) => m === q.get("measure")) ?? "views",
});
