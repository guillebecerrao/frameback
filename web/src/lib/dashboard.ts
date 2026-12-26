/** EP-010: what the dashboard shows and the words for it. Its filters live in the URL. Rules of the states: @core/board. */
import { BOARD_SECTIONS, missingOf, place, type BoardPiece, type BoardResponse, type BoardSection, type Placed, type Send } from "@core/board";
import { PUBLISH_NETWORKS, type PublishNetwork } from "@core/publish";
import { TAG_FIELDS, tagKey, type PieceTags, type TagField, type TagValues } from "@core/tags";
import { inText, listOf, networkName, sentence, shortWhen } from "./publishTo";
import { pieceTitles } from "./reviewQueue";
import { DASHBOARD } from "./routes";

/** The value of a tag filter for the pieces that have none in that field (no tag can be confused with it: see `tagMatches`). */
export const UNTAGGED = "(untagged)";
export const TAG_LABEL: Record<TagField, string> = { topic: "Topic", format: "Format", style: "Style" };

export interface DashFilters extends Record<TagField, string | null> {
  project: string | null;
  network: PublishNetwork | null;
  /** one section alone, in full */
  show: BoardSection | null;
}

const oneOf = <T extends string>(all: readonly T[], v: string | null): T | null => ((all as readonly (string | null)[]).includes(v) ? (v as T) : null);

export function readFilters(q: URLSearchParams): DashFilters {
  return { project: q.get("project") || null, network: oneOf(PUBLISH_NETWORKS, q.get("network")), show: oneOf(BOARD_SECTIONS, q.get("show")), topic: q.get("topic") || null, format: q.get("format") || null, style: q.get("style") || null };
}

/** The address of the dashboard with some filters changed; what is off is left out. */
export function dashHref(q: URLSearchParams, change: Record<string, string | null>): string {
  const next = new URLSearchParams(q);
  for (const [k, v] of Object.entries(change)) if (v) next.set(k, v); else next.delete(k);
  return next.size ? `${DASHBOARD}?${next}` : DASHBOARD;
}

export const SECTION_TITLE: Record<BoardSection, string> = { attention: "Needs attention", ready: "Ready to schedule", scheduled: "Scheduled", published: "Published" };
export const SECTION_EMPTY: Record<BoardSection, string> = { attention: "Nothing failed or in doubt.", ready: "No final waits to go out.", scheduled: "Nothing has a date.", published: "Nothing published yet." };

const tagMatches = (values: string[], wanted: string | null): boolean => !wanted || (wanted === UNTAGGED ? !values.length : values.some((v) => tagKey(v) === tagKey(wanted)));
export const matchesFilters = (p: BoardPiece, f: DashFilters): boolean => (!f.project || p.project === f.project) && TAG_FIELDS.every((t) => tagMatches(p.tags[t].values, f[t]));

export const isFiltered = (f: DashFilters): boolean => !!(f.project || f.network || TAG_FIELDS.some((t) => f[t]));

/** What the agent proposed and the owner has not settled: one tap confirms it. */
export const proposedOf = (t: PieceTags): Partial<TagValues> => Object.fromEntries(TAG_FIELDS.filter((f) => t[f].by === "agent").map((f) => [f, t[f].values]));

/** What saving settles: what changed, and every proposal that was on screen. A field nobody filled stays open for the agent. */
export function settledOf(before: PieceTags, after: TagValues): Partial<TagValues> {
  return Object.fromEntries(TAG_FIELDS.filter((f) => before[f].by === "agent" || before[f].values.join("\n") !== after[f].join("\n")).map((f) => [f, after[f]]));
}

export function placedPieces(data: BoardResponse, f: DashFilters, now: number): Placed[] {
  return data.pieces.filter((p) => matchesFilters(p, f)).map((p) => place(p, now, f.network)).filter((x) => x.sections.length > 0);
}

export const pieceKey = (p: { project: string; id: string }): string => `${p.project}\n${p.id}`;

/** "3 · The hook", as the Review list of its project says it, and the name of the project. */
export function pieceNames(data: BoardResponse): Map<string, { name: string; project: string }> {
  return new Map(data.projects.flatMap((p) => [...pieceTitles(p.pieces)].map(([id, name]) => [pieceKey({ project: p.path, id }), { name, project: p.name }] as const)));
}

export type LineTone = "good" | "warn" | "bad" | null;
export interface Line { tone: LineTone; text: string }

const networks = (sends: Send[]) => listOf([...new Set(sends.map((s) => networkName(s.network)))]);

/** What a card says first in each section. */
export function linesOf(x: Placed, section: BoardSection, now: number): Line[] {
  const of = (kind: Send["kind"]) => x.sends.filter((s) => s.kind === kind);
  switch (section) {
    case "attention": {
      const failed = of("failed").map((s): Line => ({ tone: "bad", text: `${networkName(s.network)} failed${s.error ? `: ${sentence(s.error)}` : "."}` }));
      const doubt = of("doubt");
      const due = [...new Set(of("due").map((s) => s.at))].map((at) => [at, of("due").filter((s) => s.at === at)] as const);
      return [
        ...failed,
        ...(doubt.length ? [{ tone: "warn" as const, text: `Not sure it went out on ${networks(doubt)}.` }] : []),
        ...due.map(([at, sends]): Line => ({ tone: "warn", text: `${networks(sends)}: was due ${inText(shortWhen(at, now))} and is not confirmed. Open it to check.` })),
      ];
    }
    case "ready": {
      const missing = missingOf(x.piece);
      const before = x.sends.find((s) => s.kind === "published");
      return [
        missing.length ? { tone: "warn", text: sentence(listOf(missing)).replace(/\.$/, "") } : { tone: "good", text: x.piece.cover === null ? "✓ Text ready" : "✓ Cover and text ready" },
        ...(before ? [{ tone: null, text: "An earlier version is published." }] : []),
      ];
    }
    case "scheduled": {
      const datesOf = (kind: Send["kind"]) => [...new Set(of(kind).map((s) => s.at))].sort();
      const dates = datesOf("scheduled"), checking = datesOf("checking");
      return [...(of("going").length ? [{ tone: null, text: `Going out now on ${networks(of("going"))}` }] : []), ...checking.map((at): Line => ({ tone: null, text: `Checking… It was due ${inText(shortWhen(at, now))}` })), ...dates.map((at): Line => ({ tone: null, text: shortWhen(at, now) }))];
    }
    case "published": {
      const last = of("published").map((s) => s.at).sort().at(-1);
      return last ? [{ tone: null, text: shortWhen(last, now) }] : [];
    }
  }
}

export const SEND_MARK: Record<Send["kind"], { mark: string; label: string; tone: LineTone }> = {
  published: { mark: "✓", label: "published", tone: "good" },
  scheduled: { mark: "◷", label: "scheduled", tone: null },
  checking: { mark: "◷", label: "checking whether it went out", tone: null },
  going: { mark: "◷", label: "going out", tone: null },
  failed: { mark: "✕", label: "failed", tone: "bad" },
  doubt: { mark: "?", label: "not sure it went out", tone: "warn" },
  due: { mark: "?", label: "not confirmed yet", tone: "warn" },
};

/** Networks of a card; one that repeats says its account. */
export function sendLabel(s: Send, all: readonly Send[]): string {
  return all.some((x) => x !== s && x.network === s.network && x.accountName !== s.accountName) ? `${networkName(s.network)} ${s.accountName}` : networkName(s.network);
}

/** Each account once, with the newest that happened there; of two versions published, both links are in the piece. */
export function latestSends(sends: readonly Send[]): Send[] {
  const key = (s: Send) => `${s.network} ${s.accountName}`;
  return sends.filter((s, i) => sends.findIndex((x) => key(x) === key(s) && (x.kind === s.kind || x.kind === "published" && s.kind === "published")) === i);
}
