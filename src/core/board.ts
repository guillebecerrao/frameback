/**
 * EP-010 (BL-148): the dashboard, every project's videos by what happens to them outside: ready, scheduled, published, or
 * asking for a look. The server gathers the facts (`server/board.ts`); this file holds the contract and every rule. Pure.
 *
 * A piece may be in several sections at once: published on one network and failed on another, it is in both.
 */
import type { AssetDecision } from "./asset-status.js";
import type { CachedMetrics, PublicationView, PublishNetwork } from "./publish.js";
import type { PieceTags, TagValues } from "./tags.js";

export interface BoardTarget {
  network: PublishNetwork;
  accountName: string;
  state: PublicationView["targets"][number]["state"];
  url: string | null;
  error: string | null;
}

export interface BoardPublication {
  id: string;
  createdAt: string;
  updatedAt: string;
  /** null = it went out as soon as it was sent */
  when: string | null;
  /** version of the video it carries */
  version: number | null;
  /** it carries the final the piece has now */
  current: boolean;
  /** not made by this Frameback: what it says cannot be checked (PROTOCOL §10.11) */
  foreign: boolean;
  /** past its date, and the server is finding out whether it went out; `asking`: right now */
  confirming?: { since: string; asking: boolean };
  /** posted outside Frameback, and the owner said it is this piece (BL-145) */
  linked?: true;
  targets: BoardTarget[];
}

export interface BoardPiece {
  /** path of its project */
  project: string;
  id: string;
  /** networks the manifest declares for it */
  platforms?: string[];
  /** its cover, or else its video (a frame of it is shown) */
  thumb: { file: string; at: number } | null;
  /** its approved video; null: none, or reopened for changes */
  final: { version: number | null; at: string } | null;
  reopened: boolean;
  /** null: its video takes no cover */
  cover: AssetDecision | null;
  text: AssetDecision;
  /** BL-156: what of `missingOf` the owner settles from the card: `file` to approve as final, or the covers to `choose` from */
  settle: { cover: { file: string; choose: boolean } | null; text: { file: string } | null };
  /** BL-149: proposed by the agent or settled by the owner, each tag spelled one way everywhere */
  tags: PieceTags;
  /** newest first */
  publications: BoardPublication[];
}

export interface BoardProject {
  path: string;
  name: string;
  /** every piece, to name them as the Review list does */
  pieces: { id: string; label?: string }[];
  /** pieces with a video and no final, or with their final reopened */
  inReview: number;
  /** something of the project could not be read, so a piece may be missing or may be out already */
  problem: "project" | "publications" | null;
  /** what the owner settled about its tags cannot be read */
  tagsUnreadable?: boolean;
}

/**
 * BL-150: how one post does on one network, out of what the server already knows (BL-145). `numbers: null` = published, and
 * nobody asked yet; a null inside = that network does not give it.
 */
export type BoardMetric = Pick<CachedMetrics, "project" | "piece" | "publication" | "network" | "at" | "publishedAt" | "numbers">;

/** GET /api/board: from the disk. `pieces`: those with a final or a publication. */
export interface BoardResponse {
  root: { configured: boolean; error?: string | null };
  truncated: boolean;
  projects: BoardProject[];
  pieces: BoardPiece[];
  /** tags in use in every project, the most used first */
  tagValues: TagValues;
  /** null: this server has no metrics */
  metrics: BoardMetric[] | null;
  /** the numbers missing or old are being asked for (`POST /api/board/metrics`); `error`: why the last time some could not */
  gathering: { asking: boolean; error: string | null };
}

// --------------------------------------------------------------- the rules ----

export const BOARD_SECTIONS = ["attention", "ready", "scheduled", "published"] as const;
export type BoardSection = (typeof BOARD_SECTIONS)[number];

/** Not confirmed this long after its date, or after the server began to ask if that was later, it needs a look. */
export const UNCONFIRMED_AFTER_MS = 15 * 60_000;

/**
 * - `going` being sent or processed now · `scheduled` · `published`
 * - `failed` certain, and nobody sent it again · `doubt` it may be out or not
 * - `checking` its date passed and the server is asking whether it went out · `due` it passed and that is still not known
 */
export type SendKind = "going" | "scheduled" | "checking" | "published" | "failed" | "doubt" | "due";
export interface Send extends BoardTarget {
  kind: SendKind;
  /** its date; when it was sent at once, when it was sent */
  at: string;
  publication: BoardPublication;
}

const account = (t: BoardTarget) => `${t.network} ${t.accountName}`;

/** Past its date, and not yet long enough without an answer to ask for a look. */
export const stillChecking = (p: Pick<PublicationView, "when" | "createdAt" | "confirming">, now: number): boolean =>
  !!p.confirming && now - Math.max(Date.parse(p.when ?? p.createdAt), Date.parse(p.confirming.since)) <= UNCONFIRMED_AFTER_MS;

function kindOf(p: BoardPublication, t: BoardTarget, now: number): SendKind | null {
  const open = t.state === "scheduled" || t.state === "publishing";
  if (open && p.confirming) return !stillChecking(p, now) ? "due" : t.state === "publishing" ? "going" : "checking";
  switch (t.state) {
    case "published": return "published";
    case "cancelled": return null;
    case "failed": return p.foreign ? null : "failed";
    case "sending": return "going";
    case "scheduled": return now - Date.parse(p.when ?? p.createdAt) > UNCONFIRMED_AFTER_MS ? "due" : "scheduled";
    case "publishing": return now - Math.max(Date.parse(p.updatedAt), Date.parse(p.when ?? p.createdAt)) > UNCONFIRMED_AFTER_MS ? "due" : "going";
    default: return "doubt"; // also a state this version does not know
  }
}

/** What is, was or may be out there, one per account of each publication. Cancelled ones and failures sent again are left out. */
export function sendsOf(piece: Pick<BoardPiece, "publications">, now: number): Send[] {
  const all = piece.publications.flatMap((p) => p.targets.flatMap((t): Send[] => {
    const kind = kindOf(p, t, now);
    return kind ? [{ ...t, kind, at: p.when ?? p.createdAt, publication: p }] : [];
  }));
  // a record nobody can check settles nothing, and neither does a linked post without a date
  const settles = (p: BoardPublication) => !p.foreign && !(p.linked && !p.when);
  const again = (s: Send) => all.some((x) => x.kind !== "failed" && settles(x.publication) && account(x) === account(s) && x.publication.createdAt > s.publication.createdAt);
  return all.filter((s) => s.kind !== "failed" || !again(s));
}

export interface Placed {
  piece: BoardPiece;
  /** every send of the piece, whatever the filter: no card hides a part of what happened */
  sends: Send[];
  sections: BoardSection[];
}

const SECTION_OF: Record<SendKind, BoardSection> = { going: "scheduled", scheduled: "scheduled", checking: "scheduled", published: "published", failed: "attention", doubt: "attention", due: "attention" };

/** The sections a piece belongs to; with a network, only by what happens there. A ready piece has no network yet: its declared ones count. */
export function place(piece: BoardPiece, now: number, network: PublishNetwork | null = null): Placed {
  const sends = sendsOf(piece, now);
  const found = new Set(sends.filter((s) => !network || s.network === network).map((s) => SECTION_OF[s.kind]));
  const ready = piece.final && !sends.some((s) => s.publication.current);
  if (ready && (!network || !piece.platforms?.length || piece.platforms.includes(network))) found.add("ready");
  return { piece, sends, sections: BOARD_SECTIONS.filter((s) => found.has(s)) };
}

/** The date a section is ordered by: the next to go out first, the last published first. */
export function dateIn(x: Placed, section: BoardSection): string {
  if (section === "ready") return x.piece.final?.at ?? "";
  const dates = x.sends.filter((s) => SECTION_OF[s.kind] === section).map((s) => s.at).sort();
  return (section === "scheduled" ? dates[0] : dates[dates.length - 1]) ?? "";
}

export function inSection(placed: readonly Placed[], section: BoardSection): Placed[] {
  const up = section === "scheduled" ? 1 : -1;
  return placed.filter((x) => x.sections.includes(section)).sort((a, b) => up * dateIn(a, section).localeCompare(dateIn(b, section)) || `${a.piece.project}/${a.piece.id}`.localeCompare(`${b.piece.project}/${b.piece.id}`));
}

/** BL-156: choosing and approving are two steps, and only what is approved is published. Every screen says it with these words. */
export const NOT_FINAL = "not approved as final";
export const CHOSEN_NOT_FINAL = `chosen but ${NOT_FINAL}`;

/** What a ready piece still lacks to go out with its own cover and text. Publishing without them is possible. */
export function missingOf(p: Pick<BoardPiece, "cover" | "text">): string[] {
  const out: string[] = [];
  if (p.cover === "none") out.push("no cover");
  else if (p.cover === "options") out.push("cover to choose");
  else if (p.cover === "chosen") out.push(`cover ${CHOSEN_NOT_FINAL}`);
  else if (p.cover === "unknown") out.push("cover could not be read");
  if (p.text === "none") out.push("no text");
  else if (p.text === "unknown") out.push("text could not be read");
  else if (p.text !== "final") out.push(`text ${NOT_FINAL}`);
  return out;
}
