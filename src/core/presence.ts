/**
 * Agent presence (BL-077, PROTOCOL §7 "Presence"): who is listening to a review and how far it has read, from the cursor
 * files agents already keep in `<reviewDir>/.cursors/`. No network: `frameback watch` (and the MCP long-poll) rewrite
 * their cursor file as a heartbeat; the server only reads files. Old watchers (0.1.2) write `{seq}` only, so their
 * liveness is unknown and only their read position counts.
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import type { AgentListener, PresenceAttention, PresenceStatus, ReviewAttendance, ReviewPresence } from "./api.js";
import type { Event } from "./schema.js";
import { lastSeq, p, readEvents, readReview } from "./store.js";

export const CURSOR_DIR = ".cursors";
/** how often a live consumer rewrites its cursor file */
export const HEARTBEAT_MS = 5_000;
/** a `watch` whose file is older than this is gone (killed, laptop asleep…) */
export const WATCH_TTL_MS = 20_000;
/** the MCP long-poll counts as listening this long after its last call (the agent works between calls) */
export const MCP_TTL_MS = 120_000;
/** human events unread for longer than this deserve a warning (a live watcher reads them in < 1 s) */
export const UNREAD_GRACE_MS = 60_000;
/** a submit read by a listener that stopped, with no agent event after it for this long, deserves a warning */
export const ACT_GRACE_MS = 120_000;

/** Content of `.cursors/<name>.json`. Only `seq` is required (that is all 0.1.2 writes and reads). */
export interface CursorFile {
  seq: number;
  kind?: "watch" | "mcp";
  heartbeatAt?: string;
  ttlMs?: number;
  startedAt?: string;
  stoppedAt?: string | null;
}

export const cursorPath = (reviewDir: string, name: string) => path.join(reviewDir, CURSOR_DIR, `${name}.json`);

export async function readCursorFile(reviewDir: string, name: string): Promise<CursorFile | null> {
  try {
    const data = JSON.parse(await fs.readFile(cursorPath(reviewDir, name), "utf8")) as CursorFile;
    return Number.isInteger(data?.seq) && data.seq >= 0 ? data : null;
  } catch {
    return null; // missing or unreadable
  }
}

let tmpCounter = 0;
/** Atomic (tmp + rename; a unique tmp per write, so a heartbeat and a cursor save never collide). */
export async function writeCursorFile(reviewDir: string, name: string, data: CursorFile): Promise<void> {
  const file = cursorPath(reviewDir, name);
  const tmp = `${file}.${process.pid}.${++tmpCounter}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(tmp, JSON.stringify(data) + "\n");
  await fs.rename(tmp, file);
}

async function readListeners(reviewDir: string, now: number): Promise<AgentListener[]> {
  let names: string[];
  try {
    names = (await fs.readdir(path.join(reviewDir, CURSOR_DIR))).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out: AgentListener[] = [];
  for (const file of names.sort()) {
    const name = file.slice(0, -".json".length);
    const [data, st] = await Promise.all([readCursorFile(reviewDir, name), fs.stat(cursorPath(reviewDir, name)).catch(() => null)]);
    if (!data || !st) continue;
    const heartbeat = typeof data.heartbeatAt === "string";
    const kind = data.kind === "watch" || data.kind === "mcp" ? data.kind : heartbeat ? "watch" : "unknown";
    const ttl = typeof data.ttlMs === "number" && data.ttlMs > 0 ? data.ttlMs : kind === "mcp" ? MCP_TTL_MS : WATCH_TTL_MS;
    // freshness from the file's mtime: the server's clock and the writer's agree on it even when they disagree on time
    const alive = !heartbeat ? null : !data.stoppedAt && now - st.mtimeMs <= ttl;
    out.push({ name, kind, seq: data.seq, lastSeenAt: new Date(st.mtimeMs).toISOString(), alive, stoppedAt: data.stoppedAt ?? null });
  }
  return out;
}

/** BL-114: true when a live listener (a `watch` or the MCP long-poll with a fresh heartbeat) reads this review now. */
export async function hasLiveListener(reviewDir: string, now: number = Date.now()): Promise<boolean> {
  return (await readListeners(reviewDir, now)).some((l) => l.alive === true);
}

/** EP-009: as `hasLiveListener`, and an old watcher that says nothing about its life counts while its cursor is recent (a day). */
export async function mayHaveListener(reviewDir: string, now: number = Date.now()): Promise<boolean> {
  return (await readListeners(reviewDir, now)).some((l) => l.alive === true || (l.alive === null && now - Date.parse(l.lastSeenAt) < 86_400_000));
}

export interface PresenceOptions {
  now?: number;
  unreadGraceMs?: number;
  actGraceMs?: number;
}

/**
 * Events of a review, re-read only when `events.ndjson` changed (I2: the UI polls presence, and a reviewer could poll it
 * to make the server re-read the whole log on every call). Keyed by size, mtime and inode; the log is append-only, so
 * any new event changes its size. Bounded: the oldest review is dropped past `EVENTS_CACHE_MAX`.
 */
const EVENTS_CACHE_MAX = 64;
const eventsCache = new Map<string, { key: string; events: Event[] }>();
async function cachedEvents(reviewDir: string): Promise<Event[]> {
  const st = await fs.stat(p.events(reviewDir)).catch(() => null);
  if (!st) {
    eventsCache.delete(reviewDir);
    return [];
  }
  const key = `${st.size}:${st.mtimeMs}:${st.ino}`;
  const hit = eventsCache.get(reviewDir);
  if (hit && hit.key === key) return hit.events;
  const events = await readEvents(reviewDir, 0);
  eventsCache.delete(reviewDir);
  eventsCache.set(reviewDir, { key, events });
  if (eventsCache.size > EVENTS_CACHE_MAX) eventsCache.delete(eventsCache.keys().next().value!);
  return events;
}

/** Compute the presence of agents on a review (GET /api/reviews/:rid/presence). */
export async function readPresence(reviewDir: string, opts: PresenceOptions = {}): Promise<ReviewPresence> {
  const now = opts.now ?? Date.now();
  const unreadGrace = opts.unreadGraceMs ?? UNREAD_GRACE_MS;
  const actGrace = opts.actGraceMs ?? ACT_GRACE_MS;
  const [listeners, events, review, seq] = await Promise.all([
    readListeners(reviewDir, now),
    cachedEvents(reviewDir),
    readReview(reviewDir),
    lastSeq(reviewDir),
  ]);
  const human = events.filter((e) => e.actor === "human");
  const age = (at: string) => now - (Date.parse(at) || now);

  // an old watcher that is alive reads within ~250 ms: human events it left unread for a while mean it is gone
  for (const l of listeners) {
    if (l.alive !== null) continue;
    const firstUnread = human.find((e) => e.seq > l.seq);
    if (firstUnread && age(firstUnread.at) > unreadGrace) l.alive = false;
  }

  const live = listeners.filter((l) => l.alive === true);
  const maybe = listeners.filter((l) => l.alive === null);
  const status: PresenceStatus = live.length ? "listening" : maybe.length ? "unknown" : "none";
  const counted = live.length ? live : maybe.length ? maybe : listeners;
  const readSeq = counted.length ? Math.max(...counted.map((l) => l.seq)) : null;

  // BL-141: an agent that moved the review has read the submit before it, also without a watcher (`list`, MCP)
  let moved = 0;
  let submitted = 0;
  for (const e of events) {
    if (e.type === "review.submitted") submitted = e.seq;
    else if (e.type === "review.state" && e.actor === "agent") moved = submitted;
  }
  // BL-158: closing a message of the agent, or opening it again, asks nothing of it; a reply, or `reopened`, does
  const messages = new Set(events.filter((e) => e.type === "thread.message" && e.actor === "agent" && e.data?.opened === true).map((e) => e.commentId));
  // BL-170, BL-176: nor does how the owner plays a live version (a checkbox, a track's volume); `watch` still tells both
  const asksNothing = (e: Event) =>
    e.type === "review.options_changed" || e.type === "review.volumes_changed" ||
    (e.type === "comment.human_status" && messages.has(e.commentId) && e.data?.status !== "reopened");
  const unreadEvents = human.filter((e) => e.seq > Math.max(readSeq ?? 0, moved) && !asksNothing(e));
  const unread = {
    count: unreadEvents.length,
    includesSubmit: unreadEvents.some((e) => e.type === "review.submitted"),
    oldestAt: unreadEvents[0]?.at ?? null,
  };

  let attention: PresenceAttention | null = null;
  if (unread.oldestAt && age(unread.oldestAt) > unreadGrace) {
    attention = unread.includesSubmit ? "unread_submit" : "unread_comments";
  } else if (review.state === "submitted" && status !== "listening") {
    const submit = [...human].reverse().find((e) => e.type === "review.submitted");
    const acted = submit && events.some((e) => e.seq > submit.seq && e.actor === "agent");
    if (submit && readSeq !== null && readSeq >= submit.seq && !acted && age(submit.at) > actGrace) attention = "submit_not_acted";
  }

  const last = human[human.length - 1];
  return {
    status,
    listeners,
    readSeq,
    lastSeq: seq,
    lastHuman: last ? { seq: last.seq, at: last.at, type: last.type } : null,
    unread,
    attention,
    at: new Date(now).toISOString(),
  };
}

/**
 * BL-122: who attends a review (the listeners alive now; else the ones of unknown liveness, marked `?`) and whether its
 * Process review is still waiting for an agent: the review is `submitted` and no agent event followed the last
 * `review.submitted`. Read-only, from the same files as `readPresence`.
 */
export async function readAttendance(reviewDir: string, state: string, now: number = Date.now()): Promise<ReviewAttendance> {
  // readPresence also retires old (0.1.2) watchers that left human events unread; the events come from its cache
  const [{ listeners }, events] = await Promise.all([readPresence(reviewDir, { now }), cachedEvents(reviewDir)]);
  const live = listeners.filter((l) => l.alive === true).map((l) => l.name);
  const maybe = listeners.filter((l) => l.alive === null).map((l) => `${l.name}?`);
  let notTakenSince: string | null = null;
  if (state === "submitted") {
    let submit: Event | undefined;
    for (let i = events.length - 1; i >= 0; i--) if (events[i].type === "review.submitted") { submit = events[i]; break; }
    if (submit && !events.some((e) => e.seq > submit!.seq && e.actor === "agent")) notTakenSince = submit.at;
  }
  return { presence: live.length ? "listening" : maybe.length ? "unknown" : "none", listeners: live.length ? live : maybe, notTakenSince };
}
