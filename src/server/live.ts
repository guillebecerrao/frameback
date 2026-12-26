/**
 * BL-167 (trial, phase A of BL-166) — a round composed on this Mac from a manifest and streamed as HLS. Opt-in only
 * (`frameback serve --live-trial`); without it nothing here is mounted. Owner and local only (capabilities.ts).
 *
 *   GET /api/live?dir=<folder under the root>        -> { fp, duration, size, fps, segment, playlist, warnings } | 422
 *   GET /media/live/:fp/:viewer/index.m3u8           -> VOD playlist of the whole round (fixed segments)
 *   GET /media/live/:fp/:viewer/:n.ts                -> one segment, composed on demand
 *   GET /live?dir=<folder>                           -> a bare player page (the phone only plays)
 *
 * Safety: the manifest is data. Every path is relative to the manifest's folder and checked like an attachment (never
 * absolute, `..`, hidden or a symlink out); ffmpeg gets `file:` + the resolved path, a forced demuxer per kind and
 * `-protocol_whitelist file`. The filter graph is built only from validated numbers and our own templates: no string
 * from the manifest ever enters the command. At most `maxSessions` viewers at once; a viewer's encoder stops when it
 * asks for nothing for `idleMs`; segments are cached by round fingerprint under the Frameback cache, outside the project.
 */
import { spawn, execFile, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import express, { type Express, type Request, type RequestHandler, type Response } from "express";
import {
  checkAttachment, childEnv, MANIFEST_FILES, declareOptions, declareVolumes, findBinary, findPreviousReviewBySeries, fromReview, optionValues, readOptionsState, readReview,
  readVolumesState, reviewDirForVideo, reviewExists, safeResolve, setOption, setVolume, volumeValue, VOLUME_MAX, VOLUME_MIN,
} from "../core/index.js";
import type { LiveTrackView } from "../core/api.js";
import { evenCounters } from "./live-ts.js";
import { prepareReview } from "./prepare.js";
import type { Registry, RegistryEntry } from "./registry.js";
import { changesView, type RoundChangesView, type RoundShape } from "../core/changes.js";
import { SCHEMA_VERSION, type Timeline } from "../core/schema.js";
import { LIVE_PAGE, LIVE_SCRIPT } from "./live-page.js";
import { AUDIO_EXT, AUDIO_LIMITS, audioGraph, parseMaster, parseTracks, planAudio, type LiveTrack } from "./live-audio.js";

export const LIVE_LIMITS = {
  duration: 10_800, layers: 5000, sources: 16, simultaneous: 4, width: 1920, height: 1080, files: 4000, label: 200, options: 16, optionLabel: 80,
  manifestBytes: 4 << 20, segment: 1, firstWindow: 4, window: 12, ahead: 60,
  /** layers on screen at one moment, decoded pixels of one input, inputs of one ffmpeg run, ffmpeg processes in all */
  onScreen: 16, inputPixels: 3840 * 2160, runInputs: 40, procs: 3,
  /** memory of one ffmpeg run, in 1080p decoders (a moving one ~50 MB, a still one ~30 MB, on ~190 MB): 8 keeps it near 600 MB */
  runCost: 8,
  /** the largest picture a layer is scaled to (a zoom, or `cover` on a very wide or tall source), in pixels and per side */
  scaledPixels: 3840 * 2160, scaledSide: 8192,
  /**
   * the segment cache on disk: a 48 min round at 1440×810 is about 1 GB of segments, twice that with the MP4 copies
   * desktop Chrome plays, so 4 GiB holds a whole episode in any browser plus the previous ones in part
   */
  cacheBytes: 4 * 1024 ** 3,
  /** BL-169 C2: keys per layer and in all, layers moving at one moment, shortest transition (s), corner radius (px) */
  /** a source clock second no real recording passes (also the cap when its container has no duration) */
  srcMax: 1e6,
  keysPerLayer: 8, keys: 20_000, animated: 4, transition: 0.2, radius: 2000,
} as const;

/** Bumped when the same manifest composes into different pictures: part of the fingerprint, so of the cache. */
const COMPOSE_VERSION = 6;
/** The files a validated round depends on, with their identity (path, size, mtime) when it was checked. */
const filesOf = new WeakMap<LiveRound, [string, string][]>();
/** A variant of a round (an option off, a volume) reads the same files: it keeps what they were. */
const sameFiles = (from: LiveRound, to: LiveRound): LiveRound => {
  const files = filesOf.get(from);
  if (files) filesOf.set(to, files);
  return to;
};

/**
 * Are the files a run over [t0, t1) opens still the ones that were validated? The command names paths, and ffmpeg follows
 * whatever is there by then: a file replaced by a symlink (itself or a folder above it) or by other content is not read.
 */
async function inputsAsValidated(round: LiveRound, t0: number, t1: number): Promise<boolean> {
  const files = new Set([
    ...round.layers.filter((l) => l.end > t0 && l.start < t1).map((l) => l.file),
    ...(round.tracks ?? []).map((t) => t.file),
    ...(round.audio ? [round.audio.file] : []),
  ]);
  const were = new Map(filesOf.get(round));
  const same = await Promise.all([...files].map(async (abs) => {
    const st = await fs.lstat(abs).catch(() => null);
    if (!st?.isFile() || (await fs.realpath(abs).catch(() => null)) !== abs) return false;
    const id = were.get(abs);
    return id === undefined || id.endsWith(`\u0000${st.size}\u0000${Math.floor(st.mtimeMs)}`);
  }));
  return same.every(Boolean);
}
/** Counters for tests and the log: ffprobe runs and manifest validations. */
export const liveStats = { probes: 0, parses: 0 };

/** Display size (and duration, when the container says) of a file, read without trusting its name: the PNG header, or ffprobe with the demuxer forced. */
interface Info { size: [number, number]; duration: number | null }
const sizes = new Map<string, Promise<Info | null>>();
const SIZES_MAX = 2 * LIVE_LIMITS.files + 1000;
// one cap for every ffprobe of every request (a manifest names up to 4000 files)
const PROBE_SLOTS = 4;
let probing = 0;
const probeQueue: (() => void)[] = [];
async function probeSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (probing >= PROBE_SLOTS) await new Promise<void>((r) => probeQueue.push(r));
  probing++;
  try {
    return await fn();
  } finally {
    probing--;
    probeQueue.shift()?.();
  }
}
function mediaInfo(abs: string, demux: string, identity: string): Promise<Info | null> {
  let hit = sizes.get(identity);
  if (!hit) {
    hit = demux === "image2" ? pngSize(abs).then((s) => (s ? { size: s, duration: null } : null)) : probeSlot(() => probeSize(abs, demux));
    sizes.set(identity, hit);
    // a failure may be passing (no process or file handle to spare): only an answer is remembered
    const asked = hit;
    const forget = () => void (sizes.get(identity) === asked && sizes.delete(identity));
    asked.then((info) => info ?? forget(), forget);
    while (sizes.size > SIZES_MAX) sizes.delete(sizes.keys().next().value as string);
  }
  return hit;
}
const mediaSize = async (abs: string, demux: string, identity: string): Promise<[number, number] | null> => (await mediaInfo(abs, demux, identity))?.size ?? null;
async function pngSize(abs: string): Promise<[number, number] | null> {
  const fh = await fs.open(abs, "r");
  try {
    const b = Buffer.alloc(24);
    const { bytesRead } = await fh.read(b, 0, 24, 0);
    if (bytesRead < 24 || b.readUInt32BE(0) !== 0x89504e47 || b.toString("ascii", 12, 16) !== "IHDR") return null;
    return [b.readUInt32BE(16), b.readUInt32BE(20)];
  } finally {
    await fh.close();
  }
}
async function probeSize(abs: string, demux: string): Promise<Info | null> {
  const ffprobe = await findBinary("ffprobe");
  if (!ffprobe) return null;
  liveStats.probes++;
  const args = ["-v", "error", "-protocol_whitelist", "file", "-f", demux, "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration", "-of", "csv=p=0", `file:${abs}`];
  return new Promise((resolve) => execFile(ffprobe, args, { timeout: 15_000, maxBuffer: 1 << 16, env: childEnv() }, (err, out) => {
    // the stream line is "w,h", the format line "duration" (or "N/A")
    const lines = String(out ?? "").trim().split("\n");
    const m = /^(\d+),(\d+)/.exec(lines[0] ?? "");
    const d = Number(lines[1]);
    resolve(!err && m ? { size: [Number(m[1]), Number(m[2])], duration: Number.isFinite(d) && d > 0 ? d : null } : null);
  }));
}

/** A crop kept inside the source. */
function clampCrop(c: Box, sw: number, sh: number): Box {
  const x = Math.min(c[0], sw - 2);
  const y = Math.min(c[1], sh - 2);
  return [x, y, Math.max(2, Math.min(c[2], sw - x)), Math.max(2, Math.min(c[3], sh - y))];
}

type Box = [number, number, number, number];
export type Ease = "linear" | "inOut" | [number, number, number, number];
/** BL-169 C2: one key of an animated layer; `t` from the layer's start */
export interface LiveKey { t: number; box: Box; ease: Ease; opacity: number }

/** Motion of a layer (`keys`, `fit`, `focus`, `radius`), validated; pushes problems, returns the fields to keep. */
function motion(L: Record<string, unknown>, where: string, len: number, video: boolean, problems: string[]): Partial<Pick<LiveLayer, "keys" | "fit" | "focus" | "radius" | "opacity">> {
  const out: Partial<Pick<LiveLayer, "keys" | "fit" | "focus" | "radius" | "opacity">> = {};
  if (L.opacity !== undefined) {
    if (num(L.opacity) && L.opacity >= 0 && L.opacity <= 1) out.opacity = L.opacity;
    else problems.push(`${where}: opacity must be from 0 to 1`);
  }
  if (L.radius !== undefined) {
    if (Number.isInteger(L.radius) && (L.radius as number) >= 0 && (L.radius as number) <= LIVE_LIMITS.radius) out.radius = L.radius as number;
    else problems.push(`${where}: radius must be a whole number of pixels from 0 to ${LIVE_LIMITS.radius}`);
  }
  if (video && L.fit !== undefined) {
    if (L.fit !== "cover" && L.fit !== "contain") problems.push(`${where}: fit must be cover or contain`);
    else if (L.crop !== undefined) problems.push(`${where}: use fit or crop, not both`);
    else out.fit = L.fit;
  }
  if (video && L.focus !== undefined) {
    const f = L.focus;
    if (Array.isArray(f) && f.length === 2 && f.every((n) => num(n) && n >= 0 && n <= 1)) out.focus = [f[0], f[1]];
    else problems.push(`${where}: focus must be [x, y] between 0 and 1`);
  }
  if (L.keys === undefined) return out;
  if (!Array.isArray(L.keys) || L.keys.length < 1 || L.keys.length > LIVE_LIMITS.keysPerLayer) {
    problems.push(`${where}: keys must be a list of 1 to ${LIVE_LIMITS.keysPerLayer}`);
    return out;
  }
  const keys: LiveKey[] = [];
  for (const [i, raw] of (L.keys as unknown[]).entries()) {
    const k = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const at = `${where} key ${i}`;
    const t = k.t;
    if (!num(t) || t < 0 || t > len + 1e-6) { problems.push(`${at}: t must be seconds from the layer start, within the layer`); continue; }
    if (i === 0 && t !== 0) problems.push(`${at}: the first key is at t 0`);
    if (i > 0 && keys.length && t <= keys[keys.length - 1].t) problems.push(`${at}: keys must go forward in time`);
    const b = k.box;
    if (!Array.isArray(b) || b.length !== 4 || !b.every((n) => Number.isInteger(n)) || b[2] < 2 || b[3] < 2 || b[2] > 8000 || b[3] > 8000 || Math.abs(b[0]) > 10_000 || Math.abs(b[1]) > 10_000) {
      problems.push(`${at}: box must be [x, y, w, h] in whole pixels, w and h at least 2`);
      continue;
    }
    let ease: Ease = "inOut";
    if (k.ease === "linear" || k.ease === "inOut") ease = k.ease;
    else if (Array.isArray(k.ease) && k.ease.length === 4 && k.ease.every(num) && k.ease[0] >= 0 && k.ease[0] <= 1 && k.ease[2] >= 0 && k.ease[2] <= 1 && Math.abs(k.ease[1]) <= 3 && Math.abs(k.ease[3]) <= 3) ease = [k.ease[0], k.ease[1], k.ease[2], k.ease[3]];
    else if (k.ease !== undefined) problems.push(`${at}: ease must be linear, inOut or [x1, y1, x2, y2] with x1 and x2 from 0 to 1`);
    const opacity = k.opacity === undefined ? 1 : num(k.opacity) && k.opacity >= 0 && k.opacity <= 1 ? k.opacity : (problems.push(`${at}: opacity must be from 0 to 1`), 1);
    const prev = keys[keys.length - 1];
    const box = b as Box; // may leave the canvas (a zoom): only what falls inside is drawn, at this scale
    if (prev && t - prev.t < LIVE_LIMITS.transition && (JSON.stringify(prev.box) !== JSON.stringify(box) || prev.opacity !== opacity)) problems.push(`${at}: a transition lasts at least ${LIVE_LIMITS.transition} s`);
    keys.push({ t, box, ease, opacity });
  }
  out.keys = keys;
  return out;
}

/** The stretches (round seconds) where a layer moves: between two keys that differ. */
export function transitions(l: Pick<LiveLayer, "start" | "keys">): [number, number][] {
  const k = l.keys ?? [];
  const out: [number, number][] = [];
  for (let i = 1; i < k.length; i++) if (JSON.stringify(k[i].box) !== JSON.stringify(k[i - 1].box) || k[i].opacity !== k[i - 1].opacity) out.push([l.start + k[i - 1].t, l.start + k[i].t]);
  return out;
}
export interface LiveLayer {
  kind: "video" | "clip" | "image";
  start: number;
  end: number;
  z: number;
  box: Box;
  /** absolute, checked path */
  file: string;
  /** BL-168: the source id (video) or the graphic id (clip, image), and the file's identity (path, size, mtime) */
  ref: string;
  identity: string;
  /** clip and image: the text it shows, for people (never part of the command) */
  label?: string;
  /** BL-169 C2: animated box (t from the layer start; the first key is the box at the start), fit, focus, corner radius */
  keys?: LiveKey[];
  fit?: "cover" | "contain";
  focus?: [number, number];
  radius?: number;
  /** the whole layer's opacity when it has no keys (0..1) */
  opacity?: number;
  /** the input's picture size, read when validated */
  size?: [number, number];
  /** video only; `srcStart` is in the recording's clock, `at` the clock second of the proxy's first frame */
  srcStart?: number;
  at?: number;
  crop?: Box;
  /** forced demuxer (and decoder for VP9 with alpha) */
  demux: "mov" | "matroska" | "image2";
  vp9?: boolean;
  /** BL-170: the group an option turns on and off */
  group?: string;
}
/** BL-170: a checkbox of the live version (PROTOCOL §9.14.3). */
export interface LiveOption {
  id: string;
  label: string;
  groups: string[];
  default: boolean;
}
export interface LiveRound {
  dir: string;
  duration: number;
  fps: number;
  size: [number, number];
  speed: number;
  audio: { file: string; demux: string; start: number } | null;
  /** BL-174: `audio` as a list of tracks, with their `master` (dB); absent with a single mixed audio */
  tracks?: LiveTrack[];
  master?: number;
  layers: LiveLayer[];
  warnings: string[];
  fp: string;
  /** BL-170: absent when the manifest has none */
  options?: LiveOption[];
}

/**
 * A message that quotes a manifest (a key, a group, a path) is printed by the CLI and read by agents: control and bidi
 * characters are shown as `\u001b`-style text, never sent. Every problem and warning of a round goes through here.
 */
const plainMessage = (message: string) => message.replace(/[\p{Cc}\p{Bidi_Control}]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

export class ManifestError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    const plain = problems.map(plainMessage);
    super(plain.join("; "));
    this.problems = plain;
  }
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const VIDEO_EXT: Record<string, "mov" | "matroska"> = { ".mp4": "mov", ".mov": "mov", ".m4v": "mov", ".mkv": "matroska", ".webm": "matroska" };

/** A manifest can earn a warning per key: only the first ones are kept and sent to every page. */
const capped = (warnings: string[], max = 50) => (warnings.length > max ? [...warnings.slice(0, max), `and ${warnings.length - max} more`] : warnings).map(plainMessage);

function keys(obj: Record<string, unknown>, allowed: string[], where: string, warnings: string[]): void {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) warnings.push(`${where}: unknown key '${k.slice(0, 40)}' ignored`);
}

function box(v: unknown, what: string, problems: string[], min = -10_000): Box | null {
  if (!Array.isArray(v) || v.length !== 4 || !v.every(num)) {
    problems.push(`${what} must be [x, y, w, h]`);
    return null;
  }
  const b = v.map((n) => Math.round(n)) as Box;
  if (b[0] < min || b[1] < min || b[0] > 10_000 || b[1] > 10_000 || b[2] < 2 || b[3] < 2 || b[2] > 8_000 || b[3] > 8_000) {
    problems.push(`${what} is out of range`);
    return null;
  }
  return b;
}

/**
 * Validates a manifest and resolves its files inside `dir` (the manifest's real folder). Throws ManifestError with every
 * problem found; unknown keys are warnings.
 */
/**
 * The limits that need no file, checked before any lookup or probe: layer count, distinct files, layers and video
 * layers on screen at once (from the raw start and end).
 */
function structure(m: Record<string, unknown>, duration: number, problems: string[]): void {
  const layers = Array.isArray(m.layers) ? m.layers : [];
  if (layers.length > LIVE_LIMITS.layers) return void problems.push(`at most ${LIVE_LIMITS.layers} layers`);
  const paths = new Set<string>();
  const all: { start: number; end: number }[] = [];
  const video: { start: number; end: number }[] = [];
  for (const l of layers) {
    const L = (l && typeof l === "object" ? l : {}) as Record<string, unknown>;
    if (typeof L.path === "string") paths.add(L.path);
    if (!num(L.start) || !num(L.end) || L.end <= L.start || L.end <= 0 || L.start >= duration) continue;
    const x = { start: Math.max(0, L.start), end: Math.min(duration, L.end) };
    all.push(x);
    if (L.kind === "video") video.push(x);
  }
  if (paths.size > LIVE_LIMITS.files) problems.push(`at most ${LIVE_LIMITS.files} distinct files`);
  const peak = (xs: { start: number; end: number }[]) => {
    const edges = xs.flatMap((x) => [[x.start, 1], [x.end, -1]] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let on = 0, max = 0;
    for (const [, d] of edges) max = Math.max(max, (on += d));
    return max;
  };
  if (peak(video) > LIVE_LIMITS.simultaneous) problems.push(`at most ${LIVE_LIMITS.simultaneous} video layers at the same time`);
  if (peak(all) > LIVE_LIMITS.onScreen) problems.push(`at most ${LIVE_LIMITS.onScreen} layers on screen at the same time`);
}

function groupOf(L: Record<string, unknown>, where: string, problems: string[]): { group?: string } {
  if (L.group === undefined) return {};
  if (typeof L.group === "string" && ID.test(L.group)) return { group: L.group };
  problems.push(`${where}: group must be 1 to 64 letters, digits, _ . -`);
  return {};
}

/** BL-170: the `options` of a manifest, checked against the groups its layers carry. */
function parseOptions(raw: unknown, layers: LiveLayer[], tracks: LiveTrack[] | undefined, problems: string[], warnings: string[]): LiveOption[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > LIVE_LIMITS.options) {
    problems.push(`options must be a list of at most ${LIVE_LIMITS.options}`);
    return [];
  }
  const carried = new Set([...layers, ...(tracks ?? [])].flatMap((x) => (x.group ? [x.group] : [])));
  const out: LiveOption[] = [];
  const ids = new Set<string>();
  const owned = new Set<string>();
  for (const [i, o] of raw.entries()) {
    const where = `options[${i}]`;
    const O = (o && typeof o === "object" ? o : {}) as Record<string, unknown>;
    keys(O, ["id", "label", "groups", "default"], where, warnings);
    const before = problems.length;
    if (typeof O.id !== "string" || !ID.test(O.id) || ids.has(O.id)) problems.push(`${where}: id is required and unique (letters, digits, _ . -)`);
    else ids.add(O.id);
    if (typeof O.label !== "string" || !O.label.trim() || O.label.length > LIVE_LIMITS.optionLabel || /[\p{Cc}\p{Bidi_Control}]/u.test(O.label)) problems.push(`${where}: label must be 1 to ${LIVE_LIMITS.optionLabel} characters of plain text`);
    if (typeof O.default !== "boolean") problems.push(`${where}: default must be true or false`);
    const groups = Array.isArray(O.groups) && O.groups.length >= 1 && O.groups.length <= LIVE_LIMITS.options ? (O.groups as unknown[]) : null;
    if (!groups) problems.push(`${where}: groups must list 1 to ${LIVE_LIMITS.options} groups`);
    for (const g of groups ?? []) {
      // only text is quoted: turning any JSON value into text can throw (`{"toString":1}`, very deep arrays)
      if (typeof g !== "string") problems.push(`${where}: a group is text`);
      else if (!carried.has(g)) problems.push(`${where}: no layer${tracks ? " or track" : ""} carries the group '${g.slice(0, 64)}'`);
      else if (owned.has(g)) problems.push(`${where}: the group '${g}' already belongs to an option`);
      else owned.add(g);
    }
    if (problems.length === before) out.push({ id: O.id as string, label: O.label as string, groups: groups as string[], default: O.default as boolean });
  }
  const loose = [...carried].filter((g) => !owned.has(g));
  if (loose.length) warnings.push(`no option names the group '${loose[0]}'${loose.length > 1 ? ` (and ${loose.length - 1} more)` : ""}: always drawn`);
  return out;
}

/**
 * BL-170: the round as composed for a choice: without the layers and tracks of the options that are off. It has its own
 * fingerprint (so its own cached segments); with everything drawn it is the round itself.
 */
export function withOptions(round: LiveRound, values: Record<string, boolean> | null): LiveRound {
  const off = new Set((round.options ?? []).flatMap((o) => ((values && Object.hasOwn(values, o.id) ? values[o.id] : o.default) ? [] : o.groups)));
  if (!off.size) return round;
  const fp = createHash("sha256").update(JSON.stringify([round.fp, [...off].sort()])).digest("hex").slice(0, 24);
  const on = (x: { group?: string }) => !x.group || !off.has(x.group);
  return sameFiles(round, { ...round, layers: round.layers.filter(on), ...(round.tracks ? { tracks: round.tracks.filter(on) } : {}), fp });
}

export async function parseManifest(raw: unknown, dir: string): Promise<LiveRound> {
  const problems: string[] = [];
  const warnings: string[] = [];
  const identities: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ManifestError(["the manifest must be an object"]);
  const m = raw as Record<string, unknown>;
  keys(m, ["version", "duration", "fps", "size", "speed", "audio", "master", "sources", "layers", "options"], "manifest", warnings);
  if (m.version !== 1) problems.push("version must be 1");
  const duration = num(m.duration) && m.duration > 0 && m.duration <= LIVE_LIMITS.duration ? m.duration : (problems.push(`duration must be > 0 and <= ${LIVE_LIMITS.duration}`), 0);
  const fps = num(m.fps) && m.fps >= 10 && m.fps <= 60 ? m.fps : (problems.push("fps must be between 10 and 60"), 30);
  const speed = m.speed === undefined ? 1 : num(m.speed) && m.speed >= 0.25 && m.speed <= 4 ? m.speed : (problems.push("speed must be between 0.25 and 4"), 1);
  let size: [number, number] = [2, 2];
  if (Array.isArray(m.size) && m.size.length === 2 && m.size.every((n) => Number.isInteger(n) && n >= 16 && n % 2 === 0) && (m.size[0] as number) <= LIVE_LIMITS.width && (m.size[1] as number) <= LIVE_LIMITS.height) {
    size = [m.size[0] as number, m.size[1] as number];
  } else problems.push(`size must be [w, h], even integers up to ${LIVE_LIMITS.width}×${LIVE_LIMITS.height}`);
  structure(m, duration, problems);
  if (problems.length) throw new ManifestError(problems.slice(0, 50));
  liveStats.parses++;

  // every distinct path is checked once, 32 at a time (an episode names ~1000 files)
  type Looked = { abs: string; identity: string } | { reason: string };
  const looked = new Map<string, Promise<Looked>>();
  const look = (rel: string): Promise<Looked> => {
    let hit = looked.get(rel);
    if (!hit) {
      hit = (async () => {
        const c = await checkAttachment(dir, rel);
        if (!c.ok) return { reason: c.reason };
        const st = await fs.stat(c.abs);
        return { abs: c.abs, identity: `${c.rel}\u0000${st.size}\u0000${Math.floor(st.mtimeMs)}` };
      })();
      looked.set(rel, hit);
    }
    return hit;
  };
  {
    const rels = new Set<string>();
    const add = (o: unknown) => { const p = (o as Record<string, unknown> | null)?.path; if (typeof p === "string" && p) rels.add(p); };
    (Array.isArray(m.audio) ? m.audio.slice(0, AUDIO_LIMITS.tracks) : [m.audio]).forEach(add);
    if (m.sources && typeof m.sources === "object") Object.values(m.sources as Record<string, unknown>).slice(0, LIVE_LIMITS.sources).forEach(add);
    if (Array.isArray(m.layers)) m.layers.slice(0, LIVE_LIMITS.layers).forEach(add);
    const all = [...rels].slice(0, LIVE_LIMITS.files + 1);
    for (let i = 0; i < all.length; i += 32) await Promise.all(all.slice(i, i + 32).map(look));
  }
  const file = async (rel: unknown, what: string): Promise<string | null> => {
    if (typeof rel !== "string" || !rel) {
      problems.push(`${what}: path is required`);
      return null;
    }
    const r = await look(rel);
    if ("reason" in r) {
      problems.push(`${what}: ${r.reason}`);
      return null;
    }
    identities.push(r.identity);
    idOf.set(r.abs, r.identity);
    return r.abs;
  };
  const idOf = new Map<string, string>();
  /** the size of an input, refused when unreadable or larger than LIVE_LIMITS.inputPixels */
  const sized = async (abs: string, demux: string, what: string): Promise<[number, number] | null> => {
    if (problems.length) return null; // already refused: no more probes
    const wh = await mediaSize(abs, demux, `${demux}\u0000${abs}\u0000${idOf.get(abs)}`);
    if (!wh || wh[0] < 1 || wh[1] < 1) problems.push(`${what}: can't read its size`);
    else if (wh[0] * wh[1] > LIVE_LIMITS.inputPixels) problems.push(`${what}: too large (${wh[0]}×${wh[1]}; at most 3840×2160 pixels)`);
    else return wh;
    return null;
  };
  const ext = (p: string) => path.extname(p).toLowerCase();

  let audio: LiveRound["audio"] = null;
  let tracks: LiveTrack[] | undefined;
  let master: number | undefined;
  if (Array.isArray(m.audio)) {
    master = parseMaster(m.master, problems);
    tracks = await parseTracks(m.audio, { problems, warnings, file, maxTime: LIVE_LIMITS.duration * 2, maxSource: LIVE_LIMITS.srcMax });
  } else if (m.audio !== undefined) {
    const a = m.audio as Record<string, unknown>;
    if (!a || typeof a !== "object") problems.push("audio must be an object");
    else {
      keys(a, ["path", "start"], "audio", warnings);
      const abs = await file(a.path, "audio");
      const start = a.start === undefined ? 0 : num(a.start) && a.start >= 0 && a.start <= LIVE_LIMITS.duration ? a.start : (problems.push("audio.start must be >= 0"), 0);
      const demux = abs ? AUDIO_EXT[ext(abs)] : undefined;
      if (abs && !demux) problems.push("audio: use .m4a, .mp4, .aac, .wav or .mp3");
      if (abs && demux) audio = { file: abs, demux, start };
    }
  }

  const sources = new Map<string, string>();
  /** seconds each source's file lasts (when its container says) */
  const durations = new Map<string, number>();
  const clocks = new Map<string, number>();
  const rawSources = m.sources && typeof m.sources === "object" && !Array.isArray(m.sources) ? (m.sources as Record<string, unknown>) : (problems.push("sources must be an object"), {});
  if (Object.keys(rawSources).length > LIVE_LIMITS.sources) problems.push(`at most ${LIVE_LIMITS.sources} sources`);
  for (const [id, s] of Object.entries(rawSources).slice(0, LIVE_LIMITS.sources)) {
    if (!ID.test(id)) {
      problems.push("a source id is invalid (letters, digits, _ . -)");
      continue;
    }
    if (!s || typeof s !== "object") {
      problems.push(`source ${id} must be an object`);
      continue;
    }
    const S = s as Record<string, unknown>;
    keys(S, ["path", "at"], `source ${id}`, warnings);
    if (S.at !== undefined && !(num(S.at) && S.at >= 0 && S.at <= 1e6)) problems.push(`source ${id}: at must be a number of seconds >= 0`);
    else clocks.set(id, (S.at as number | undefined) ?? 0);
    const abs = await file(S.path, `source ${id}`);
    if (abs && !VIDEO_EXT[ext(abs)]) problems.push(`source ${id}: use .mp4, .mov, .m4v, .mkv or .webm`);
    else if (abs && (await sized(abs, VIDEO_EXT[ext(abs)], `source ${id}`))) {
      sources.set(id, abs);
      const dur = (await mediaInfo(abs, VIDEO_EXT[ext(abs)], `${VIDEO_EXT[ext(abs)]}\u0000${abs}\u0000${idOf.get(abs)}`))?.duration;
      if (dur) durations.set(id, dur);
    }
  }

  const layers: LiveLayer[] = [];
  /** the position of each layer in the manifest, to name it in a problem */
  const indexOf = new Map<LiveLayer, number>();
  const rawLayers = Array.isArray(m.layers) ? m.layers : (problems.push("layers must be an array"), []);
  if (rawLayers.length > LIVE_LIMITS.layers) problems.push(`at most ${LIVE_LIMITS.layers} layers`);
  for (const [i, l] of rawLayers.slice(0, LIVE_LIMITS.layers).entries()) {
    const where = `layer ${i}`;
    if (!l || typeof l !== "object") {
      problems.push(`${where} must be an object`);
      continue;
    }
    const L = l as Record<string, unknown>;
    const kind = L.kind;
    const before = problems.length;
    if (!num(L.start) || !num(L.end) || L.start < -LIVE_LIMITS.duration || L.end > LIVE_LIMITS.duration * 2) problems.push(`${where}: start and end must be numbers`);
    else if (L.end <= L.start || L.end <= 0 || L.start >= duration) {
      warnings.push(`${where}: shows nothing (empty or outside the live version), ignored`);
      continue;
    }
    const z = L.z === undefined ? 0 : num(L.z) && Math.abs(L.z) <= 1000 ? L.z : (problems.push(`${where}: z must be a number`), 0);
    const full: Box = [0, 0, size[0], size[1]];
    if (kind === "video") {
      keys(L, ["kind", "source", "start", "end", "srcStart", "box", "crop", "z", "keys", "fit", "focus", "radius", "opacity", "group"], where, warnings);
      const mo = motion(L, where, (L.end as number) - (L.start as number), true, problems);
      const src = typeof L.source === "string" ? sources.get(L.source) : undefined;
      if (!src) problems.push(`${where}: unknown source`);
      const at = typeof L.source === "string" ? clocks.get(L.source) ?? 0 : 0;
      const room = typeof L.source === "string" ? durations.get(L.source) ?? null : null;
      if (!num(L.srcStart) || L.srcStart < 0) problems.push(`${where}: srcStart must be >= 0`);
      else if (L.srcStart < at) problems.push(`${where}: srcStart is before its source's proxy starts (at ${at})`);
      else if (L.srcStart > at + (room ?? LIVE_LIMITS.srcMax)) problems.push(`${where}: srcStart is past the end of its source (${room ? `${f(at + room)} s` : `${LIVE_LIMITS.srcMax} s`})`);
      const b = L.box === undefined && mo.keys?.length ? mo.keys[0].box : box(L.box, `${where} box`, problems);
      const crop = L.crop === undefined ? undefined : box(L.crop, `${where} crop`, problems, 0) ?? undefined;
      const wh = src && !problems.length ? await mediaSize(src, VIDEO_EXT[ext(src)], `${VIDEO_EXT[ext(src)]}\u0000${src}\u0000${idOf.get(src)}`) : null;
      if (problems.length === before && src && b && wh) {
        indexOf.set(layers[layers.length] = { kind, start: L.start as number, end: L.end as number, z, box: b, file: src, ref: L.source as string, identity: idOf.get(src) ?? "", ...groupOf(L, where, problems), srcStart: L.srcStart as number, ...(at ? { at } : {}), crop: crop && clampCrop(crop, wh[0], wh[1]), demux: VIDEO_EXT[ext(src)], size: wh, ...mo }, i);
      }
    } else if (kind === "clip" || kind === "image") {
      keys(L, ["kind", "id", "label", "path", "start", "end", "box", "z", "keys", "radius", "opacity", "group"], where, warnings);
      const mo = motion(L, where, (L.end as number) - (L.start as number), false, problems);
      if (L.label !== undefined && (typeof L.label !== "string" || L.label.length > LIVE_LIMITS.label)) problems.push(`${where}: label must be text of at most ${LIVE_LIMITS.label} characters`);
      if (typeof L.id !== "string" || !ID.test(L.id)) problems.push(`${where}: id is required (letters, digits, _ . -)`);
      const b = L.box === undefined ? mo.keys?.[0]?.box ?? full : box(L.box, `${where} box`, problems);
      const abs = await file(L.path, where);
      const e = abs ? ext(abs) : "";
      if (abs && kind === "clip" && e !== ".mov" && e !== ".webm") problems.push(`${where}: a clip is a .mov (ProRes 4444) or a .webm (VP9)`);
      if (abs && kind === "image" && e !== ".png") problems.push(`${where}: an image is a .png`);
      const demux = kind === "image" ? "image2" : e === ".webm" ? "matroska" : "mov";
      const wh = problems.length === before && abs && b ? await sized(abs, demux, where) : null;
      if (wh && abs && b) {
        indexOf.set(layers[layers.length] = { size: wh, kind, start: L.start as number, end: L.end as number, z, box: b, file: abs, ref: L.id as string, identity: idOf.get(abs) ?? "", ...(typeof L.label === "string" && L.label ? { label: L.label } : {}), ...groupOf(L, where, problems), demux, vp9: e === ".webm", ...mo }, i);
      }
    } else problems.push(`${where}: kind must be video, clip or image`);
  }
  for (const l of layers) {
    const [w, h] = scaledSize(l);
    if (w * h > LIVE_LIMITS.scaledPixels || Math.max(w, h) > LIVE_LIMITS.scaledSide) {
      problems.push(`layer ${indexOf.get(l)}: its picture would be scaled to ${w}×${h} (at most ${LIVE_LIMITS.scaledPixels} pixels, ${LIVE_LIMITS.scaledSide} per side)`);
    }
    if (problems.length >= 50) break;
  }
  // at most N video sources, and M layers in all, on screen at once
  const peak = (ls: LiveLayer[]) => {
    const edges = ls.flatMap((l) => [[l.start, 1], [l.end, -1]] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let on = 0, max = 0;
    for (const [, d] of edges) max = Math.max(max, (on += d));
    return max;
  };
  if (peak(layers.filter((l) => l.kind === "video")) > LIVE_LIMITS.simultaneous) problems.push(`at most ${LIVE_LIMITS.simultaneous} video layers at the same time`);
  if (peak(layers) > LIVE_LIMITS.onScreen) problems.push(`at most ${LIVE_LIMITS.onScreen} layers on screen at the same time`);
  if (layers.reduce((n, l) => n + (l.keys?.length ?? 0), 0) > LIVE_LIMITS.keys) problems.push(`at most ${LIVE_LIMITS.keys} keys in all`);
  {
    const moving = layers.flatMap((l) => transitions(l).map(([a, b]) => ({ start: a, end: b })));
    const edges = moving.flatMap((x) => [[x.start, 1], [x.end, -1]] as const).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let on = 0, max = 0;
    for (const [, d] of edges) max = Math.max(max, (on += d));
    if (max > LIVE_LIMITS.animated) problems.push(`at most ${LIVE_LIMITS.animated} layers moving at the same moment`);
  }
  if (layers.some((l) => l.kind !== "video" && l.radius)) warnings.push("round corners are drawn on video layers only");
  // times come rounded to the millisecond: a layer that long of one frame is a whole frame
  const short = layers.filter((l) => l.end - l.start < 1 / fps - 0.001).map((l) => indexOf.get(l)!).sort((a, b) => a - b);
  if (short.length) {
    const named = short.slice(0, 5).join(", ") + (short.length > 5 ? ` and ${short.length - 5} more` : "");
    warnings.push(`${short.length} ${short.length === 1 ? "layer is" : "layers are"} shorter than one frame and may never show: ${short.length === 1 ? "layer" : "layers"} ${named}`);
  }
  if (new Set(identities).size > LIVE_LIMITS.files) problems.push(`at most ${LIVE_LIMITS.files} distinct files`);
  if (m.master !== undefined && !tracks) warnings.push("master is for audio as a list of tracks: ignored");
  // BL-170: every limit above and below is checked with all the options on
  const options = parseOptions(m.options, layers, tracks, problems, warnings);
  if (problems.length) throw new ManifestError(problems.slice(0, 50));
  // stable order: lower z first; equal z keeps the manifest order (later on top)
  const ordered = layers.map((l, i) => ({ l, i })).sort((a, b) => a.l.z - b.l.z || a.i - b.i).map((x) => x.l);
  problems.push(...tooDense({ duration, fps, speed, layers: ordered, tracks, master }));
  if (problems.length) throw new ManifestError(problems);
  const round = { dir, duration, fps, size, speed, audio, ...(tracks ? { tracks, master } : {}), layers: ordered, warnings: capped(warnings), ...(options.length ? { options } : {}) };
  const fp = createHash("sha256").update(JSON.stringify({ compose: COMPOSE_VERSION, round, files: identities.sort() })).digest("hex").slice(0, 24);
  const out = { ...round, fp };
  filesOf.set(out, [...idOf.entries()]);
  return out;
}

/**
 * BL-176: the round with the owner's volumes. Only those of the tracks it sums change the sound, and then it has its own
 * fingerprint; a single mixed `audio` is never touched.
 */
export function withVolumes(round: LiveRound, volumes: Record<string, number>): LiveRound {
  if (!round.tracks) return round;
  const set = round.tracks.flatMap((t) => { const db = volumeValue(volumes, t.id); return db ? [[t.id, db] as const] : []; }).sort(([a], [b]) => (a < b ? -1 : 1));
  if (!set.length) return round;
  const fp = createHash("sha256").update(JSON.stringify([round.fp, set])).digest("hex").slice(0, 24);
  return sameFiles(round, { ...round, tracks: round.tracks.map((t) => { const db = volumeValue(volumes, t.id); return db ? { ...t, volume: db } : t; }), fp });
}

/**
 * BL-176: the volumes of the nearest earlier version of the series that stored any. Versions without tracks (a single
 * mix, a render) in between do not lose them.
 */
async function volumesBefore(roundDir: string): Promise<Record<string, number> | undefined> {
  let video = roundDir;
  for (let i = 0; i < 100; i++) {
    const dir = await findPreviousReviewBySeries(video);
    if (!dir) return undefined;
    const { volumes } = await readVolumesState(dir);
    if (Object.keys(volumes).length) return volumes;
    const review = await readReview(dir).catch(() => null);
    if (!review) return undefined;
    video = fromReview(dir, review.video.file);
  }
  return undefined;
}

/** BL-170: what was chosen on the nearest earlier version of the series that had options (renders have none). */
async function chosenBefore(roundDir: string): Promise<Record<string, boolean> | undefined> {
  let video = roundDir;
  for (let i = 0; i < 10; i++) {
    const dir = await findPreviousReviewBySeries(video);
    if (!dir) return undefined;
    const state = await readOptionsState(dir);
    if (Object.keys(state.declared).length) return state.chosen;
    const review = await readReview(dir).catch(() => null);
    if (!review) return undefined;
    video = fromReview(dir, review.video.file);
  }
  return undefined;
}

// ------------------------------------------------------------ approval (C4) --

/**
 * The validated round of a folder (null when it does not validate) and the SHA-256 of the very bytes of manifest.json it
 * was made from (null when they were not read): what an approval freezes and what it says was looked at come from one read.
 */
export async function readRound(dirAbs: string): Promise<{ round: LiveRound | null; sha256: string | null }> {
  const c = await checkAttachment(dirAbs, "manifest.json");
  if (!c.ok || (await fs.stat(c.abs)).size > LIVE_LIMITS.manifestBytes) return { round: null, sha256: null };
  let sha256: string | null = null;
  try {
    const bytes = await fs.readFile(c.abs);
    sha256 = createHash("sha256").update(bytes).digest("hex");
    return { round: await parseManifest(JSON.parse(bytes.toString("utf8")), dirAbs), sha256 };
  } catch {
    return { round: null, sha256 };
  }
}

/** The validated round of a folder, or null: the same guard on the manifest as when it is played. */
export async function loadRound(dirAbs: string): Promise<LiveRound | null> {
  return (await readRound(dirAbs)).round;
}

/**
 * The montage of a live version: what is shown and when. Boxes, crops, keys, files, proxies and audio are not part of it,
 * so changing one of those is not another montage.
 */
export function montageOfRound(round: LiveRound): string {
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  const layers = round.layers.map((l) => [l.kind, l.ref, r3(l.start), r3(l.end), l.srcStart === undefined ? null : r3(l.srcStart), ...(l.group ? [l.group] : [])]);
  // BL-174: audio is not part of the montage, so neither is what an option does to tracks alone
  const audioOnly = new Set((round.tracks ?? []).flatMap((t) => (t.group && !round.layers.some((l) => l.group === t.group) ? [t.group] : [])));
  const picture = round.options?.map((o) => [o.id, o.groups.filter((g) => !audioOnly.has(g))] as const).filter(([, groups]) => groups.length);
  const options = picture?.length ? picture : undefined;
  return createHash("sha256").update(JSON.stringify({ duration: round.duration, speed: round.speed, layers, ...(options ? { options } : {}) })).digest("hex");
}

// ------------------------------------------------------------ what changed --

/** BL-168: a round as pieces (video layers: their source, in their box) and graphics (clips and images, by id). */
export function shapeOfRound(round: LiveRound): RoundShape {
  const inside = (l: LiveLayer) => ({ start: Math.max(0, l.start), end: Math.min(round.duration, l.end) });
  const look = (l: LiveLayer) => [l.crop ?? null, l.fit ?? null, l.focus ?? null, l.radius ?? 0, l.z];
  const pieces = round.layers.filter((l) => l.kind === "video").flatMap((l) => {
    const { start, end } = inside(l);
    const piece = (a: number, b: number, key: unknown) => {
      const srcStart = l.srcStart! + (a - l.start) * round.speed;
      return { name: l.ref, key: JSON.stringify(key), start: a, end: b, srcStart, srcEnd: srcStart + (b - a) * round.speed };
    };
    const k = l.keys ?? [];
    if (k.length < 2) return end > start ? [piece(start, end, [k[0]?.box ?? l.box, k[0]?.opacity ?? 1, ...look(l)])] : [];
    // one stretch per key interval: still (a box) or moving (from, to, ease), so a moved transition marks only its stretch
    const out = [];
    for (let i = 0; i < k.length; i++) {
      const a = Math.max(start, l.start + k[i].t), b = Math.min(end, i + 1 < k.length ? l.start + k[i + 1].t : l.end);
      if (b <= a) continue;
      const next = k[i + 1];
      const still = !next || (JSON.stringify(next.box) === JSON.stringify(k[i].box) && next.opacity === k[i].opacity);
      out.push(piece(a, b, still ? [k[i].box, k[i].opacity, ...look(l)] : ["move", k[i].box, next.box, k[i].opacity, next.opacity, next.ease, ...look(l)]));
    }
    return out;
  });
  const graphics = round.layers.filter((l) => l.kind !== "video").map((l) => ({ id: l.ref, type: l.kind, label: l.ref, ...inside(l), sig: JSON.stringify([l.identity, l.box, l.z, l.keys ?? null, l.radius ?? 0]) }));
  return { duration: round.duration, pieces, graphics };
}

/**
 * BL-169 C1: the timeline a round's review freezes: `cuts` = its video layers (source clock), `graphics` = its clips and
 * images by id. Lanes, "what changed" and carry-over then work as for any version.
 */
export function timelineOfRound(round: LiveRound): Timeline {
  // independent of BL-168 (shapeOfRound): one cut per video layer, one item per graphic
  const r3 = (n: number) => Math.round(n * 1000) / 1000;
  const shown = round.layers.map((l) => ({ l, start: Math.max(0, l.start), end: Math.min(round.duration, l.end) })).filter((x) => x.end > x.start);
  const cuts = shown.filter((x) => x.l.kind === "video").map(({ l, start, end }, i) => {
    const srcStart = l.srcStart! + (start - l.start) * round.speed;
    return { id: `layer:${i}`, type: "cut", start: r3(start), end: r3(end), source: { name: l.ref, start: r3(srcStart), end: r3(srcStart + (end - start) * round.speed) } };
  });
  const graphics = shown.filter((x) => x.l.kind !== "video").map(({ l, start, end }) => ({ id: l.ref, type: l.kind, start: r3(start), end: r3(end), ...(l.label ? { label: l.label } : {}) }));
  return {
    schemaVersion: SCHEMA_VERSION, duration: round.duration, origin: "round",
    tracks: [{ id: "cuts", label: "Cuts", kind: "segments", items: cuts }, { id: "graphics", label: "Graphics", kind: "segments", items: graphics }],
  };
}

const ROUND_NAME = /^(.*?)v(\d{1,4})(\.round)?$/;

/**
 * BL-168: the previous round of a round folder (relative to the root): the highest lower version of the same series
 * (`<series>_vNN.round`, or the trial's `vNN`) that holds a manifest, in the same folder, in its `anteriores/`, or in the
 * folder above when it already is in `anteriores/`. Every candidate passes the same guard as a manifest.
 */
export async function previousRoundDir(root: string, rel: string): Promise<string | null> {
  const parts = rel.split("/").filter(Boolean);
  const m = ROUND_NAME.exec(parts.pop() ?? "");
  if (!m) return null;
  const [, series, n, ext = ""] = m;
  const here = parts.join("/");
  const dirs = [here, here ? `${here}/anteriores` : "anteriores"];
  if (parts[parts.length - 1] === "anteriores") dirs.push(parts.slice(0, -1).join("/"));
  let best: { rel: string; n: number } | null = null;
  for (const d of dirs) {
    const where = d ? await safeResolve(root, d) : { ok: true as const, abs: await fs.realpath(root) };
    if (!where.ok) continue;
    for (const name of await fs.readdir(where.abs).catch(() => [] as string[])) {
      const c = ROUND_NAME.exec(name);
      if (!c || c[1] !== series || (c[3] ?? "") !== ext || Number(c[2]) >= Number(n) || (best && Number(c[2]) <= best.n)) continue;
      const cand = d ? `${d}/${name}` : name;
      if ((await checkAttachment(root, `${cand}/manifest.json`)).ok) best = { rel: cand, n: Number(c[2]) };
    }
  }
  return best?.rel ?? null;
}

// ------------------------------------------------------------------ command --

const f = (n: number) => {
  const r = Math.round(n * 1000) / 1000;
  if (!Number.isFinite(r)) throw new RangeError("a time that is not a number reached the command");
  return r.toFixed(3);
};

/** The segments of a round: count and the duration of each one. */
export function segmentsOf(round: Pick<LiveRound, "duration">, seg: number = LIVE_LIMITS.segment): number[] {
  const n = Math.ceil(round.duration / seg - 1e-6);
  return Array.from({ length: n }, (_, i) => Math.min(seg, round.duration - i * seg));
}

export interface EncodeChoice {
  encoder: "h264_videotoolbox" | "libx264";
  /** false when this ffmpeg cannot drop packets by their time (`noise=drop`): runs then meet as they are (BL-178) */
  dropPackets?: boolean;
}

// ------------------------------------------------------- the AAC packet grid --

const AAC_FRAME = 1024, RATE = 48_000;
/** The timestamp of second 0 in every segment: room for the encoder's priming, never negative. */
export const TS_BASE = 1;
/** AAC frames each run encodes before and after the ones it keeps: the encoder settles on real audio. */
const LEAD = 4, TAIL = 4;

/**
 * BL-178: which audio a run of segments [t0, t1) encodes and which of its packets it keeps. One grid for the whole version:
 * packet k holds samples [k×1024, (k+1)×1024), so any run makes the same segments. A segment takes the packets that start
 * in its second.
 */
function audioSpan(t0: number, t1: number, duration: number, choice: EncodeChoice) {
  if (choice.dropPackets === false) return { from: Math.round(t0 * RATE), to: Math.round(t1 * RATE), keep: null };
  const frame = (t: number) => Math.ceil((t * RATE) / AAC_FRAME - 1e-6);
  const k0 = frame(t0);
  const k1 = frame(Math.min(t1, duration));
  const from = Math.max(0, k0 - LEAD) * AAC_FRAME;
  // the encoder's first packet (priming) is one frame before the first sample: packet k comes this long after it
  const after = (k: number) => String((k * AAC_FRAME - from + AAC_FRAME / 2) / RATE);
  // the priming packet is left out of the first second too: its sound would start before the picture, and a player that
  // starts its clock there shows every frame of that segment one late
  return { from, to: (k1 + TAIL) * AAC_FRAME, keep: { lo: after(k0), hi: after(k1) } };
}

// ------------------------------------------------------------- composing --

/** How much earlier than the first wanted moment a source is opened, so the frame on screen at that moment is read. */
const PREROLL = 0.5;
/** Source times come rounded to the millisecond: a frame that starts this close after the moment is that moment's. */
const EXACT = 0.001;
/**
 * The output frames [first, after) of a window that fall in [off, off + dur) window seconds. A time given in
 * milliseconds for a frame boundary counts as that boundary.
 */
function framesIn(off: number, dur: number, fps: number): [number, number] {
  return [Math.max(0, Math.ceil(off * fps - 0.05)), Math.ceil((off + dur) * fps - 0.05)];
}
const n6 = (v: number) => String(Math.round(v * 1e6) / 1e6);
/** Timestamps that put frame N of a chain on output frame `first + N` of the window (the same expression everywhere). */
const place = (first: number, fps: number) => `settb=AVTB,setpts=(N+${first})/(${n6(fps)}*TB)`;

/** A stretch of a layer between two keys inside a window: still (one key) or moving (from k0 to k1). Round seconds. */
interface Seg { a: number; b: number; k0: LiveKey; k1: LiveKey | null }
/**
 * One layer inside a window: ONE chain and ONE overlay however many keys it has (its box and opacity are expressions
 * over time, piece by piece). Source seconds from `src`. Splitting a layer into one overlay per key made the graph hold
 * the frames that later overlays wait for (1080p30, one moving layer: 1.2 GB).
 */
interface Piece { l: LiveLayer; a: number; b: number; src: number; len: number; k0: LiveKey; segs: Seg[]; moving: boolean; parts: { a: number; b: number; src: number }[] }
/** One ffmpeg input: consecutive still cuts of one source read once and cut apart in the graph. */
interface Group { l: LiveLayer; ss: number; dur: number; pieces: Piece[]; endA: number }
/** Largest forward jump in a source (seconds) still read through instead of opening it again. */
const REUSE_GAP = 3;

const still = (l: LiveLayer): LiveKey => ({ t: 0, box: l.keys?.[0]?.box ?? l.box, ease: "linear", opacity: l.keys?.[0]?.opacity ?? l.opacity ?? 1 });
const same = (x: LiveKey, y: LiveKey) => x.opacity === y.opacity && x.box.every((v, i) => v === y.box[i]);

const looksSame = (x: Piece, y: Piece) => !x.moving && !y.moving && same(x.k0, y.k0) && x.l.kind === "video" && y.l.kind === "video" && x.l.z === y.l.z
  && JSON.stringify([x.l.crop, x.l.fit, x.l.focus, x.l.radius]) === JSON.stringify([y.l.crop, y.l.fit, y.l.focus, y.l.radius]);

/**
 * The inputs of a window: one piece per layer. Consecutive still cuts of one source share one input (read once, cut apart
 * in the graph); a layer that moves always opens its own input and is never shared (its decoder is not split).
 */
function plan(round: LiveRound, t0: number, t1: number): { groups: Group[]; order: Piece[] } {
  const groups: Group[] = [];
  const order: Piece[] = [];
  const lastOf = new Map<string, Group>();
  for (const l of round.layers) {
    const A = Math.max(l.start, t0);
    const B = Math.min(l.end, t1);
    if (B - A <= 1e-3) continue;
    const [j0, j1] = framesIn(A - t0, B - A, round.fps);
    if (j1 <= j0) continue; // between two output frames: never seen
    const srcAt = (t: number) => (l.kind === "video" ? l.srcStart! - (l.at ?? 0) + (t - l.start) * round.speed : t - l.start);
    const k = l.keys && l.keys.length > 1 ? l.keys : null;
    const segs: Seg[] = [];
    if (!k) segs.push({ a: A, b: B, k0: still(l), k1: null });
    else for (let i = 0; i < k.length; i++) {
      const a = Math.max(A, l.start + k[i].t);
      const b = Math.min(B, i + 1 < k.length ? l.start + k[i + 1].t : l.end);
      if (b - a <= 1e-3) continue;
      const next = k[i + 1];
      segs.push({ a, b, k0: k[i], k1: next && !same(k[i], next) ? next : null });
    }
    if (!segs.length) continue;
    const moving = segs.some((x) => x.k1);
    const p: Piece = { l, a: A, b: B, src: srcAt(A), len: (B - A) * (l.kind === "video" ? round.speed : 1), k0: segs[0].k0, segs, moving, parts: [] };
    p.parts = [{ a: A, b: B, src: p.src }];
    const key = `${l.file}\u0000${l.demux}`;
    const g = l.kind === "video" && !moving ? lastOf.get(key) : undefined;
    const end = g ? g.ss + g.dur : 0;
    if (g && p.a >= g.endA - 1e-3 && p.src >= end - 1e-3 && p.src - end <= REUSE_GAP && g.pieces.length < 24) {
      // a cut that continues the previous one in the same place and look joins its chain (concatenated in the graph)
      const prev = g.pieces[g.pieces.length - 1];
      if (looksSame(prev, p) && Math.abs(p.a - prev.b) < 1e-3 && prev.parts.length < 16) {
        prev.parts.push(...p.parts);
        prev.b = p.b;
        prev.len += p.len;
      } else {
        g.pieces.push(p);
        order.push(p);
      }
      g.dur = p.src + p.len - g.ss;
      g.endA = p.b;
      continue;
    }
    const ng: Group = { l, ss: p.src, dur: p.len, pieces: [p], endA: p.b };
    groups.push(ng);
    if (l.kind === "video" && !moving) lastOf.set(key, ng);
    else lastOf.delete(key);
    order.push(p);
  }
  return { groups, order };
}

/** ffmpeg inputs a window [t0, t1) needs (audio aside): what the engine keeps under LIVE_LIMITS.runInputs. */
export function inputCount(round: LiveRound, t0: number, t1: number): number {
  return plan(round, t0, t1).groups.length;
}

/** ffmpeg audio inputs a window [t0, t1) needs: kept under AUDIO_LIMITS.inputs. */
export function audioInputCount(round: Pick<LiveRound, "tracks" | "master">, t0: number, t1: number): number {
  return round.tracks ? planAudio(round.tracks, round.master ?? 0, t0, t1).length : 0;
}

/** How far past its ends a transition goes: the lowest and highest progress of its cubic-bezier (it may overshoot). */
function easeRange(ease: Ease): [number, number] {
  if (!Array.isArray(ease)) return [0, 1];
  const [, y1, , y2] = ease;
  let lo = 0, hi = 1;
  for (let i = 1; i < 64; i++) {
    const s = i / 64;
    const y = 3 * y1 * s * (1 - s) ** 2 + 3 * y2 * s * s * (1 - s) + s ** 3;
    lo = Math.min(lo, y);
    hi = Math.max(hi, y);
  }
  return [lo, hi];
}

/** The largest picture a layer is scaled to on its way to the frame: its box, or what `fit` needs to cover or fit it. */
export function scaledSize(l: Pick<LiveLayer, "box" | "keys" | "fit" | "crop" | "size">): [number, number] {
  const keys = l.keys?.length ? l.keys : null;
  const boxes: Box[] = keys ? keys.map((k) => k.box) : [l.box];
  for (let i = 1; keys && i < keys.length; i++) {
    for (const p of easeRange(keys[i - 1].ease)) boxes.push(keys[i - 1].box.map((v, c) => v + (keys[i].box[c] - v) * p) as Box);
  }
  const [sw, sh] = l.crop ? [l.crop[2], l.crop[3]] : l.size ?? [1, 1];
  let out: [number, number] = [2, 2];
  for (const [, , w, h] of boxes) {
    const K = l.fit === "cover" ? Math.max(w / sw, h / sh) : l.fit === "contain" ? Math.min(w / sw, h / sh) : null;
    const [cw, ch] = K === null ? [w, h] : [K * sw, K * sh];
    out = [Math.max(out[0], Math.ceil(cw)), Math.max(out[1], Math.ceil(ch))];
  }
  return out;
}

/**
 * What the decoders of a window [t0, t1) weigh, in 1080p decoders: a moving input counts by its pixels, a still one half,
 * an image by its pixels too (0.2 while still, 0.4 while it moves and is scaled frame by frame: measured, ~35 MB and
 * ~150 MB for a 4K PNG); a picture scaled past 1080p adds its extra pixels. The engine shortens a window until this
 * stays under LIVE_LIMITS.runCost, and a round where one segment alone passes it is refused.
 */
export function runCost(round: LiveRound, t0: number, t1: number): number {
  return weigh(plan(round, t0, t1).groups);
}

// asked for every second a layer touches: computed once
const areas = new WeakMap<LiveLayer, number>();
function scaledArea(l: LiveLayer): number {
  let a = areas.get(l);
  if (a === undefined) areas.set(l, (a = scaledSize(l).reduce((w, h) => w * h)));
  return a;
}

function weigh(groups: Group[]): number {
  const full = 1920 * 1080;
  return groups.reduce((n, g) => {
    const [w, h] = g.l.size ?? [1920, 1080];
    const moving = g.pieces.some((p) => p.moving);
    const scaled = Math.max(...g.pieces.map((p) => scaledArea(p.l)));
    return n + (w * h) / full * (g.l.kind === "image" ? (moving ? 0.4 : 0.2) : moving ? 1 : 0.5) + Math.max(0, scaled / full - 1) * (moving ? 1 : 0.5);
  }, 0);
}

/**
 * The limits of one ffmpeg run, checked on every segment: the engine can shorten a window down to one segment, never
 * below. Each segment is planned with the layers that touch it only, so the work grows with layers on screen × seconds.
 */
function tooDense(round: Pick<LiveRound, "duration" | "fps" | "speed" | "layers" | "tracks" | "master">, seg: number = LIVE_LIMITS.segment): string[] {
  const count = Math.ceil(round.duration / seg - 1e-6);
  const touching: LiveLayer[][] = Array.from({ length: count }, () => []);
  for (const l of round.layers) {
    for (let i = Math.max(0, Math.floor(l.start / seg)); i < Math.min(count, Math.ceil(l.end / seg)); i++) touching[i].push(l);
  }
  const out: string[] = [];
  for (let i = 0; i < count && out.length < 5; i++) {
    const t0 = i * seg, t1 = Math.min(round.duration, t0 + seg);
    const { groups } = plan({ ...(round as LiveRound), layers: touching[i] }, t0, t1);
    const at = `second ${f(t0).replace(/\.000$/, "")} of the live version`;
    if (groups.length > LIVE_LIMITS.runInputs) out.push(`${at}: ${groups.length} inputs in one second, at most ${LIVE_LIMITS.runInputs} (too many layers one after another)`);
    const cost = weigh(groups);
    if (cost > LIVE_LIMITS.runCost) out.push(`${at}: its pictures weigh ${Math.round(cost * 10) / 10}, at most ${LIVE_LIMITS.runCost} (a moving 1920×1080 input weighs 1, a still one 0.5)`);
    const heard = audioInputCount(round, t0, t1);
    if (heard > AUDIO_LIMITS.inputs) out.push(`${at}: ${heard} audio inputs in one second, at most ${AUDIO_LIMITS.inputs} (too many clips that jump around their files)`);
  }
  return out;
}

const n4 = (v: number) => String(Math.round(v * 10000) / 10000);
const even = (e: string) => `2*ceil(max(2,${e})/2)`;

/** Eased progress (0..1) of a transition from T0 to T1 (window seconds), in ffmpeg expression syntax over `tv`. */
function eased(T0: number, T1: number, ease: Ease, tv: string): string {
  const u = `clip((${tv}-${n4(T0)})/${n4(Math.max(T1 - T0, 1e-3))},0,1)`;
  if (ease === "linear") return u;
  const [x1, y1, x2, y2] = ease === "inOut" ? [0.42, 0, 0.58, 1] : ease;
  // cubic-bezier: x(s) = u solved by Newton (8 steps from s = u), then y(s); st/ld registers, no ';' in the graph
  const s = "ld(1)";
  const X = `(3*${n4(x1)}*${s}*(1-${s})*(1-${s})+3*${n4(x2)}*${s}*${s}*(1-${s})+${s}*${s}*${s})`;
  const D = `(3*${n4(x1)}*(1-${s})*(1-${s})+6*(${n4(x2 - x1)})*${s}*(1-${s})+3*(${n4(1 - x2)})*${s}*${s})`;
  let e = `0*st(0,${u})+0*st(1,ld(0))`;
  for (let i = 0; i < 8; i++) e += `+0*st(1,clip(${s}-(${X}-ld(0))/max(${D},0.0001),0,1))`;
  return `(${e}+3*${n4(y1)}*${s}*(1-${s})*(1-${s})+3*${n4(y2)}*${s}*${s}*(1-${s})+${s}*${s}*${s})`;
}

/** Box and opacity of a piece as expressions of the time `tv` (numbers when still): one `if` per stretch between keys. */
function animate(p: Piece, t0: number, tv: string) {
  if (!p.moving) return { box: p.k0.box.map(String), op: n4(p.k0.opacity), moving: false };
  const part = (s: Seg, pick: (k: LiveKey) => number, E: string | null) => {
    const v0 = pick(s.k0);
    return !s.k1 || E === null || v0 === pick(s.k1) ? n4(v0) : `(${n4(v0)}+(${n4(pick(s.k1) - v0)})*${E})`;
  };
  const over = (pick: (k: LiveKey) => number): string => {
    const all = p.segs.flatMap((s) => (s.k1 ? [pick(s.k0), pick(s.k1)] : [pick(s.k0)]));
    if (all.every((v) => v === all[0])) return n4(all[0]); // a quantity that never changes stays a number
    const build = (i: number): string => {
      const s = p.segs[i];
      const E = s.k1 ? eased(p.l.start + s.k0.t - t0, p.l.start + s.k1.t - t0, s.k1.ease, tv) : null;
      const here = part(s, pick, E);
      return i === p.segs.length - 1 ? here : `if(lt(${tv},${n4(s.b - t0)}),${here},${build(i + 1)})`;
    };
    return build(0);
  };
  return { box: [0, 1, 2, 3].map((c) => over((k) => k.box[c])), op: over((k) => k.opacity), moving: true };
}

/**
 * The most pixels one picture input may decode to. The size an input was accepted with is what its container declares,
 * which the stream inside need not obey; the decoder enforces this on what it really finds. It is the cap on inputs, with
 * room for how decoders round a picture up (a 3840×2160 video is coded as 3840×2176).
 */
export function maxDecodedPixels(size?: [number, number]): number {
  const coded = (n: number) => Math.ceil(n / 64) * 64;
  return Math.max(coded(3840) * coded(2160), size ? coded(size[0]) * coded(size[1]) : 0);
}

/**
 * ffmpeg arguments that compose segments [first, last) of a round into `outDir/<n>.ts`, each completed segment's name
 * printed on stdout. Only numbers and resolved paths: tested in live.test.ts.
 */
export function buildArgs(round: LiveRound, first: number, last: number, outDir: string, choice: EncodeChoice, seg: number = LIVE_LIMITS.segment): string[] {
  const t0 = first * seg;
  const t1 = Math.min(round.duration, last * seg);
  const D = t1 - t0;
  const [W, H] = round.size;
  const fps = round.fps;
  const args = ["-hide_banner", "-nostdin", "-v", "error", "-y"];
  const chains: string[] = [`color=c=black:s=${W}x${H}:r=${fps}:d=${f(D)}[b0]`];
  const { groups, order } = plan(round, t0, t1);
  const labelOf = new Map<Piece, string>();
  groups.forEach((g, k) => {
    // where the input is opened: a little early for video and clips (see PREROLL)
    const ss = Number(f(Math.max(0, g.ss - PREROLL)));
    const l = g.l;
    const len = g.pieces.length === 1 ? g.pieces[0].b - g.pieces[0].a : 0;
    args.push("-protocol_whitelist", "file");
    // one decoder thread (two for clips and for pictures above 1080p): a threaded decoder keeps a dozen frames in flight,
    // 50-100 MB per 1080p input, and a window may open dozens of inputs
    args.push("-threads", l.kind === "clip" || (l.kind === "video" && l.size && l.size[0] * l.size[1] > 1920 * 1080) ? "2" : "1");
    args.push("-max_pixels", String(maxDecodedPixels(l.size)));
    const read = ["-f", l.demux, "-ss", f(ss), "-t", f(g.ss + g.dur - ss + 0.1), "-i", `file:${l.file}`];
    if (l.kind === "video") args.push(...read);
    else if (l.kind === "clip") {
      if (l.vp9) args.push("-c:v", "libvpx-vp9");
      args.push(...read);
    } else args.push("-f", "image2", "-pattern_type", "none", "-framerate", String(fps), "-i", `file:${l.file}`);
    const parts = g.pieces.reduce((n, p) => n + p.parts.length, 0);
    if (l.kind === "image") return void labelOf.set(g.pieces[0], `${k}:v:0`);
    const speed = l.kind === "video" ? round.speed : 1;
    if (parts > 1) chains.push(`[${k}:v:0]split=${parts}${Array.from({ length: parts }, (_, i) => `[g${k}_${i}]`).join("")}`);
    let q = 0;
    g.pieces.forEach((p, i) => {
      // For every output frame, the source frame that is on screen at its moment: the last one that started by then
      // (floor, as the final render does). `fps` rounding up gives output frame n the last input not after it.
      const cut = p.parts.map((x) => {
        const [first, after] = framesIn(x.a - t0, x.b - x.a, fps);
        const at = x.src + (first / fps - (x.a - t0)) * speed; // source time of the first output frame of this part
        const from = parts > 1 ? `g${k}_${q++}` : `${k}:v:0`;
        return `[${from}]settb=AVTB,setpts=PTS-(${n6(at - ss + EXACT)})/TB,fps=fps=${n6(fps / speed)}:round=up:start_time=0,trim=end_frame=${after - first}`;
      });
      const [first] = framesIn(p.a - t0, p.b - p.a, fps);
      if (cut.length === 1) chains.push(`${cut[0]},${place(first, fps)}[t${k}_${i}]`);
      else {
        cut.forEach((c, n) => chains.push(`${c},setpts=PTS-STARTPTS[t${k}_${i}_${n}]`));
        chains.push(`${cut.map((_, n) => `[t${k}_${i}_${n}]`).join("")}concat=n=${cut.length}:v=1:a=0,${place(first, fps)}[t${k}_${i}]`);
      }
      labelOf.set(p, `t${k}_${i}`);
    });
  });
  let base = "b0";
  order.forEach((p, j) => {
    const l = p.l;
    const [first, after] = framesIn(p.a - t0, p.b - p.a, fps);
    const len = (after - first) / fps;
    const enable = `enable='gte(t,${n6((first - 0.5) / fps)})*lt(t,${n6((after - 0.5) / fps)})'`;
    const next = `b${j + 1}`;
    // video and clips are already on their output frames. A picture is decoded once and that frame is repeated (reading
    // the file again for every frame, with a threaded decoder, kept dozens of them in memory: 2 GB for five 4K ones)
    const head = l.kind === "image" ? ["loop=loop=-1:size=1", `trim=end_frame=${Math.ceil((p.b - p.a + 0.1) * fps)}`, place(first, fps)] : [];
    const A = animate(p, t0, "t");
    const [bx, by, bw, bh] = A.box;
    const masked = l.kind === "video" && (!!l.fit || (l.radius ?? 0) > 0 || A.op !== "1");
    const ev = A.moving ? ":eval=frame" : "";
    if (!masked) {
      // the plain path: scaled to the box (per frame while it moves), placed at its corner
      const ops = [...head];
      if (l.crop) ops.push(`crop=${l.crop[2]}:${l.crop[3]}:${l.crop[0]}:${l.crop[1]}`);
      const scaled = A.moving ? `scale=w='${even(bw)}':h='${even(bh)}':eval=frame` : `scale=${bw}:${bh}`;
      const fading = l.kind !== "video" && A.op !== "1";
      if (fading && A.moving) {
        // a graphic that moves and fades: the alpha is applied at the file's own (fixed) size, before the per-frame scale.
        // `blend` refuses frames whose size changes from one frame to the next.
        ops.push("format=yuva420p");
        chains.push(`[${labelOf.get(p)}]${ops.join(",")},split[o${j}][a${j}0]`);
        chains.push(`[a${j}0]alphaextract[a${j}]`);
        chains.push(`color=c=white:s=16x16:r=${fps}:d=${f(len)},format=yuv420p,${place(first, fps)},geq=lum='clip(255*(${animate(p, t0, "T").op}),0,255)':cb=128:cr=128,format=gray[f${j}0]`);
        chains.push(`[f${j}0][a${j}]scale2ref=w=iw:h=ih:flags=neighbor[f${j}][a${j}r]`);
        chains.push(`[a${j}r][f${j}]blend=all_mode=multiply[ma${j}]`);
        chains.push(`[o${j}][ma${j}]alphamerge,${scaled}[l${j}]`);
      } else {
        ops.push(scaled);
        if (l.kind !== "video") ops.push("format=yuva420p");
        if (fading) ops.push(`colorchannelmixer=aa=${A.op}`);
        chains.push(`[${labelOf.get(p)}]${ops.join(",")}[l${j}]`);
      }
      chains.push(`[${base}][l${j}]overlay=x='${bx}':y='${by}'${ev}:eof_action=pass:${enable}[${next}]`);
      base = next;
      return;
    }
    // video with fit, round corners or opacity: drawn on a fixed canvas (the union of its boxes) with a mask
    const boxes = p.segs.flatMap((x) => (x.k1 ? [x.k0.box, x.k1.box] : [x.k0.box]));
    // the canvas is the part of that union inside the frame, however far a zoomed box goes. Its corner is even: it is laid
    // on the 4:2:0 picture, which only takes even positions. Inside it everything is 4:4:4, so the video, the mask and the
    // corner pieces land on the pixel asked for (BL-172: 4:2:0 moved odd ones and left a line of video outside the corners)
    const UX = 2 * Math.floor(Math.max(0, Math.min(...boxes.map((b) => b[0]))) / 2);
    const UY = 2 * Math.floor(Math.max(0, Math.min(...boxes.map((b) => b[1]))) / 2);
    const UW = 2 * Math.ceil((Math.max(0, Math.min(W, Math.max(...boxes.map((b) => b[0] + b[2]))) - UX) + 2) / 2);
    const UH = 2 * Math.ceil((Math.max(0, Math.min(H, Math.max(...boxes.map((b) => b[1] + b[3]))) - UY) + 2) / 2);
    const [sw, sh] = l.crop ? [l.crop[2], l.crop[3]] : l.size ?? [W, H];
    const [fx, fy] = l.focus ?? [0.5, 0.5];
    const BW = even(bw);
    const BH = even(bh);
    const K = l.fit ? `${l.fit === "cover" ? "max" : "min"}((${bw})/${sw},(${bh})/${sh})` : "";
    const CW = l.fit ? even(`${K}*${sw}`) : BW;
    const CH = l.fit ? even(`${K}*${sh}`) : BH;
    const contain = l.fit === "contain";
    // the mask is the box to the pixel, not the box rounded up to the even size the video is scaled to (which covers it)
    const exact = (at: string, size: string) => `max(2,round((${at})+(${size}))-round(${at}))`;
    const MX = contain ? `(${bx})+max(0,((${BW})-(${CW}))*${n4(fx)})` : `round(${bx})`;
    const MY = contain ? `(${by})+max(0,((${BH})-(${CH}))*${n4(fy)})` : `round(${by})`;
    const MW = contain ? `min(${CW},${exact(bx, bw)})` : exact(bx, bw);
    const MH = contain ? `min(${CH},${exact(by, bh)})` : exact(by, bh);
    const ops = [...head];
    if (l.crop) ops.push(`crop=${l.crop[2]}:${l.crop[3]}:${l.crop[0]}:${l.crop[1]}`);
    ops.push(`scale=w='${CW}':h='${CH}'${ev}`);
    chains.push(`[${labelOf.get(p)}]${ops.join(",")}[s${j}]`);
    const canvas = (fmt: string, dur: number) => `color=c=black:s=${UW}x${UH}:r=${fps}:d=${f(dur)},format=${fmt},${place(first, fps)}`;
    chains.push(`${canvas("yuv444p", len)}[c${j}]`);
    chains.push(`[c${j}][s${j}]overlay=x='(${bx})-${UX}+((${BW})-overlay_w)*${n4(fx)}':y='(${by})-${UY}+((${BH})-overlay_h)*${n4(fy)}'${ev}:eof_action=pass:format=yuv444[v${j}]`);
    // the mask: one frame looped while still; per frame while moving (opacity in the white, 4 corner pieces)
    const md = A.moving ? len : 1 / fps;
    const T = animate(p, t0, "T").op;
    chains.push(`color=c=white:s=16x16:r=${fps}:d=${f(md)},format=yuv420p,${place(first, fps)},geq=lum='clip(255*(${T}),0,255)':cb=128:cr=128,scale=w='${MW}':h='${MH}'${ev}:flags=neighbor[mw${j}]`);
    chains.push(`${canvas("yuv444p", md)}[mc${j}]`);
    let m = `m${j}_0`;
    chains.push(`[mc${j}][mw${j}]overlay=x='(${MX})-${UX}':y='(${MY})-${UY}'${ev}:format=yuv444[${m}]`);
    const R = Math.min(l.radius ?? 0, ...boxes.map((b) => Math.floor(Math.min(b[2], b[3]) / 2)));
    if (R > 0) {
      const loop = A.moving ? `,loop=loop=-1:size=1,trim=duration=${f(len)},${place(first, fps)}` : `,${place(first, fps)}`;
      chains.push(`color=c=black:s=${R}x${R}:r=${fps}:d=${f(1 / fps)},format=yuva444p,geq=lum=0:cb=128:cr=128:a='255*clip(hypot(${R}-X-0.5,${R}-Y-0.5)-${R}+0.5,0,1)'${loop},split=4[q${j}a][q${j}b0][q${j}c0][q${j}d0]`);
      chains.push(`[q${j}b0]hflip[q${j}b]`, `[q${j}c0]vflip[q${j}c]`, `[q${j}d0]hflip,vflip[q${j}d]`);
      const at = [["0", "0"], [`(${MW})-${R}`, "0"], ["0", `(${MH})-${R}`], [`(${MW})-${R}`, `(${MH})-${R}`]];
      ["a", "b", "c", "d"].forEach((q, i) => {
        const nm = `m${j}_${i + 1}`;
        chains.push(`[${m}][q${j}${q}]overlay=x='(${MX})-${UX}+${at[i][0]}':y='(${MY})-${UY}+${at[i][1]}'${ev}:format=yuv444[${nm}]`);
        m = nm;
      });
    }
    const held = A.moving ? "" : `,loop=loop=-1:size=1,trim=duration=${f(len)},${place(first, fps)}`;
    chains.push(`[${m}]format=gray${held}[k${j}]`);
    chains.push(`[v${j}][k${j}]alphamerge[l${j}]`);
    chains.push(`[${base}][l${j}]overlay=x=${UX}:y=${UY}:eof_action=pass:${enable}[${next}]`);
    base = next;
  });
  chains.push(`[${base}]format=yuv420p[vout]`);
  const span = audioSpan(t0, t1, round.duration, choice);
  chains.push(`anullsrc=r=${RATE}:cl=stereo,atrim=end_sample=${span.to - span.from}[sil]`);
  // a single mixed `audio` is summed like a track (one the page does not list), so it is read to the sample as well
  const single = round.audio && round.audio.start < round.duration ? round.audio : null;
  const tracks: LiveTrack[] = round.tracks ?? (single ? [{ id: "", label: "", path: "", file: single.file, demux: single.demux, clips: [{ start: single.start, end: round.duration, srcStart: 0 }], gain: [] }] : []);
  // the audio is on the video's clock, where the window starts at t0: what is encoded ahead of it comes before
  const mix = audioGraph(tracks, round.master ?? 0, span.from / RATE, span.to / RATE, groups.length, "sil", Math.round(t0 * RATE) - span.from);
  args.push(...mix.args);
  chains.push(...mix.chains);
  const gop = Math.round(fps * seg);
  const bitrate = Math.max(300, Math.round((W * H * fps * 0.08) / 1000));
  args.push("-filter_complex", chains.join(";"), "-map", "[vout]", "-map", "[aout]");
  // the audio runs past both ends and is cut by packets; `-t` would cut it by time
  if (span.keep) args.push("-bsf:a", `noise=drop=lt((pts-startpts)*tb\\,${span.keep.lo})+gte((pts-startpts)*tb\\,${span.keep.hi})`);
  else args.push("-t", f(D));
  if (choice.encoder === "h264_videotoolbox") args.push("-c:v", "h264_videotoolbox", "-realtime", "1", "-b:v", `${bitrate}k`);
  // no B-frames: a reordered picture decodes before its time, and the MP4 for MSE would show the video that much later
  else args.push("-c:v", "libx264", "-preset", "veryfast", "-bf", "0", "-b:v", `${bitrate}k`, "-sc_threshold", "0");
  args.push("-g", String(gop), "-force_key_frames", `expr:gte(t,n_forced*${seg})`, "-pix_fmt", "yuv420p");
  args.push("-c:a", "aac", "-b:a", "128k", "-ac", "2", "-ar", "48000");
  args.push("-output_ts_offset", f(t0 + TS_BASE), "-muxdelay", "0", "-muxpreload", "0");
  args.push("-f", "segment", "-segment_time", String(seg), "-segment_format", "mpegts", "-segment_start_number", String(first));
  args.push("-reset_timestamps", "0", "-segment_list", "pipe:1", "-segment_list_type", "flat", path.join(outDir, "%d.ts"));
  return args;
}

/** Viewers whose encoder only composes ahead (more than 2 segments past what they watch): paused while another seeks. */
export function readAheadToPause(sessions: { viewer: string; lastN: number; run?: { next: number } }[], seeker: string): string[] {
  return sessions.filter((s) => s.viewer !== seeker && s.run && s.run.next > s.lastN + 2).map((s) => s.viewer);
}

export function playlist(round: LiveRound, seg: number = LIVE_LIMITS.segment): string {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3", `#EXT-X-TARGETDURATION:${Math.ceil(seg)}`, "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-INDEPENDENT-SEGMENTS"];
  segmentsOf(round, seg).forEach((d, i) => lines.push(`#EXTINF:${d.toFixed(3)},`, `${i}.ts`));
  lines.push("#EXT-X-ENDLIST", "");
  return lines.join("\n");
}

// ------------------------------------------------------------------- engine --

export class BusyError extends Error {}

interface Run {
  proc: ChildProcess;
  fp: string;
  first: number;
  last: number;
  /** next segment index this run will print */
  next: number;
  dir: string;
  killed: boolean;
  /** killed by the wall-clock limit (a stuck ffmpeg) */
  timedOut: boolean;
  closed: Promise<void>;
}
interface Session {
  viewer: string;
  seen: number;
  lastN: number;
  /** the round it asked for last (what it is watching) */
  fp?: string;
  run?: Run;
  /** decisions of one viewer run one at a time: parallel requests never start parallel encoders */
  lock: Promise<void>;
}

export interface LiveEngineOptions {
  cacheDir: string;
  maxSessions?: number;
  /** ffmpeg processes at once, every viewer together (default LIVE_LIMITS.procs) */
  maxProcs?: number;
  idleMs?: number;
  /** wall-clock limit of one run, from the seconds it composes (default: 3 times that, at least 10 s) */
  runTimeout?: (windowSeconds: number) => number;
  keepRounds?: number;
  now?: () => number;
  /** the ffmpeg to run (default: the one found on this computer); tests stand in their own */
  ffmpeg?: string;
  /** wall-clock limit of one remux to fragmented MP4 (default 20 s) */
  remuxTimeout?: number;
  /** how long a request waits for its segment (default 30 s) */
  waitTimeout?: number;
  /** size of the segment cache on disk, in bytes (default LIVE_LIMITS.cacheBytes) */
  cacheBytes?: number;
}

/** Stats for measurements and tests. */
export interface LiveStats {
  sessions: number;
  runs: number;
  peakRuns: number;
  started: number;
  segmentsMade: number;
}

/** a viewer silent for this long may be replaced when both places are taken */
const QUIET_MS = 6_000;

/**
 * A segment as fragmented MP4 for Media Source Extensions, placed by the page at its second (`timestampOffset`): each
 * track keeps its own start relative to it (BL-178). Without `noise=drop` it is remuxed from its own first timestamp.
 */
function remuxArgs(ts: string, dropPackets: boolean): string[] {
  const read = ["-hide_banner", "-nostdin", "-v", "error", "-y"];
  const input = ["-protocol_whitelist", "file", "-f", "mpegts", "-i", `file:${ts}`, "-map", "0", "-c", "copy"];
  // delay_moov: the AAC config only exists once the first packet is read, and MSE refuses a header without it.
  // No edit list (MSE players differ on them): the timestamps alone say where each track starts.
  const movflags = "frag_keyframe+empty_moov+delay_moov+default_base_moof";
  const mp4 = ["-use_editlist", "0", "-movflags"];
  if (!dropPackets) return [...read, ...input, "-bsf:a", "aac_adtstoasc", ...mp4, movflags];
  const start = TS_BASE + Number(path.basename(ts, ".ts")) * LIVE_LIMITS.segment;
  return [...read, "-copyts", ...input, "-bsf:a", "aac_adtstoasc", "-output_ts_offset", (-start).toFixed(6),
    "-avoid_negative_ts", "disabled", ...mp4, `${movflags}+frag_discont`];
}

/** ffmpeg's last line without its folders: what goes to the log and the answer. */
function lastLine(stderr: string): string {
  const line = stderr.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? "no message";
  return line.replace(/(?:file:)?(?<![\w.])\/.*\//g, "").slice(0, 200);
}

/**
 * The option that reads the filter graph from a file, by `ffmpeg -version`: `-/filter_complex` is ffmpeg 7.0 and later,
 * `-filter_complex_script` the form before (5.1 in Debian bookworm, 6.1 in Ubuntu 24.04), gone in 8. A build that does
 * not say a release number is taken for a new one.
 */
export function graphFileFlag(version: string): string {
  return ffmpegMajor(version) < 7 ? "-filter_complex_script" : "-/filter_complex";
}

/** The release number of `ffmpeg -version`, or NaN when the build does not say one (a development build). */
const ffmpegMajor = (version: string) => Number(/^ffmpeg version n?(\d+)\./.exec(version)?.[1]);

/**
 * Can this ffmpeg drop packets by their time (BL-178)? `noise=drop` must be there, and from release 6 on: 5.1 (Debian
 * bookworm) lists the option but the runs do not come out right with it.
 */
export function canDropPackets(version: string, noiseHelp: string): boolean {
  return /^\s*-drop\s/m.test(noiseHelp) && !(ffmpegMajor(version) < 6);
}

export class LiveEngine {
  private rounds = new Map<string, LiveRound>();
  private sessions = new Map<string, Session>();
  private waiters = new Map<string, { resolve: (f: string) => void; reject: (e: Error) => void }[]>();
  private choice: Promise<EncodeChoice | null> | null = null;
  private timer: NodeJS.Timeout;
  private closed = false;
  /** every encoder not gone yet (the superseded ones too) and every remux: close() ends them all */
  private readonly encoders = new Set<Run>();
  private readonly remuxers = new Set<ChildProcess>();
  readonly stats: LiveStats = { sessions: 0, runs: 0, peakRuns: 0, started: 0, segmentsMade: 0 };
  private readonly max: number;
  private readonly maxProcs: number;
  private readonly idle: number;
  private readonly now: () => number;

  constructor(private opts: LiveEngineOptions) {
    this.max = opts.maxSessions ?? 2;
    this.maxProcs = opts.maxProcs ?? LIVE_LIMITS.procs;
    this.idle = opts.idleMs ?? 30_000;
    this.now = opts.now ?? Date.now;
    this.timer = setInterval(() => this.sweep(), Math.min(5_000, this.idle / 2));
    this.timer.unref();
    void this.sweepRuns().catch(() => undefined);
    void this.keepPrivate(opts.cacheDir, 2).catch(() => undefined);
  }

  /**
   * The segments are the owner's pictures and sound: folders 0700, files 0600. New ones are made so; this puts right what
   * an earlier version left. Links are neither followed nor changed.
   */
  private async keepPrivate(at: string, depth: number): Promise<void> {
    const st = await fs.lstat(at).catch(() => null);
    if (st?.isFile()) return fs.chmod(at, 0o600).catch(() => undefined);
    if (!st?.isDirectory()) return;
    await fs.chmod(at, 0o700).catch(() => undefined);
    // the cache holds round folders and `runs/`, which holds one folder per run
    if (depth < 0) return;
    for (const name of await fs.readdir(at).catch(() => [] as string[])) await this.keepPrivate(path.join(at, name), depth - 1);
  }

  /**
   * Run folders left by a server that did not stop cleanly. The cache may be shared with another running server: a
   * folder goes only when the process that made it (its name starts with the pid) is gone, or when it is older than any
   * run can last.
   */
  private async sweepRuns(): Promise<void> {
    const runs = path.join(this.opts.cacheDir, "runs");
    const gone = (pid: number) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === "ESRCH";
      }
    };
    for (const name of await fs.readdir(runs).catch(() => [] as string[])) {
      const st = await fs.stat(path.join(runs, name)).catch(() => null);
      const owner = /^(\d+)-[a-f0-9]+$/.exec(name);
      if (st && (Date.now() - st.mtimeMs > 3_600_000 || (owner && gone(Number(owner[1]))))) await fs.rm(path.join(runs, name), { recursive: true, force: true });
    }
  }

  register(round: LiveRound): void {
    if (!this.rounds.has(round.fp)) {
      this.rounds.set(round.fp, round);
      while (this.rounds.size > 16) this.rounds.delete(this.rounds.keys().next().value as string);
      void this.prune().catch(() => undefined); // tidying up: the next round tries again
    }
  }

  round(fp: string): LiveRound | undefined {
    return this.rounds.get(fp);
  }

  private segFile(fp: string, n: number): string {
    return path.join(this.opts.cacheDir, fp, `${n}.ts`);
  }

  private async exists(p: string): Promise<boolean> {
    return fs.stat(p).then((s) => s.isFile(), () => false);
  }

  /** A cached file that is being asked for: marked as just used, so the byte limit takes it last. */
  private async used(p: string): Promise<boolean> {
    if (!(await this.exists(p))) return false;
    const now = new Date();
    await fs.utimes(p, now, now).catch(() => undefined);
    return true;
  }

  private serial<T>(s: Session, job: () => Promise<T>): Promise<T> {
    const p = s.lock.then(job, job);
    s.lock = p.then(() => undefined, () => undefined);
    return p;
  }

  /** The cached file of segment `n`, composing it (and what follows) if needed. */
  async segment(fp: string, viewer: string, n: number): Promise<string> {
    const round = this.rounds.get(fp);
    const total = round ? segmentsOf(round).length : 0;
    if (!round || !Number.isInteger(n) || n < 0 || n >= total) throw new RangeError("unknown segment");
    const session = this.session(viewer);
    session.seen = this.now();
    session.lastN = n;
    session.fp = fp;
    const file = this.segFile(fp, n);
    if (await this.used(file)) {
      this.continueAfter(session, round);
      return file;
    }
    await this.serial(session, async () => {
      if (await this.exists(file)) return;
      const run = session.run;
      const coming = run && run.fp === fp && n >= run.first && n < run.last && n <= run.next + 3;
      if (!coming) {
        // the viewer who jumps goes first: other viewers' read-ahead pauses (it resumes when they ask again)
        const others = [...this.sessions.values()];
        await Promise.all(readAheadToPause(others.map((o) => ({ viewer: o.viewer, lastN: o.lastN, run: o.run })), viewer).map((v) => this.stop(this.sessions.get(v)!)));
        await this.start(session, round, n, LIVE_LIMITS.firstWindow, true);
      }
    });
    return this.wait(fp, n);
  }

  private session(viewer: string): Session {
    let s = this.sessions.get(viewer);
    if (s) return s;
    this.sweep();
    if (this.sessions.size >= this.max) {
      // a viewer that has asked for nothing in a while (tab closed, paused and filled up) gives up its place
      const quiet = [...this.sessions.values()].filter((o) => this.now() - o.seen > QUIET_MS).sort((a, b) => a.seen - b.seen)[0];
      if (quiet) this.drop(quiet);
    }
    if (this.sessions.size >= this.max) throw new BusyError("two viewers are already watching");
    s = { viewer, seen: this.now(), lastN: 0, lock: Promise.resolve() };
    this.sessions.set(viewer, s);
    this.stats.sessions = this.sessions.size;
    return s;
  }

  private async wait(fp: string, n: number): Promise<string> {
    const key = `${fp}/${n}`;
    const p = new Promise<string>((resolve, reject) => {
      const list = this.waiters.get(key) ?? [];
      // busy, not broken: the player asks again (503)
      const timeout = setTimeout(() => reject(new BusyError("segment timed out")), this.opts.waitTimeout ?? 30_000);
      timeout.unref();
      list.push({ resolve: (v) => (clearTimeout(timeout), resolve(v)), reject: (e) => (clearTimeout(timeout), reject(e)) });
      this.waiters.set(key, list);
    });
    // heard from the start: `settle` may refuse it while we look at the disk below, and a rejection nobody hears ends the
    // server. The caller still gets it from `p`.
    p.catch(() => undefined);
    // it may have landed between the decision and now
    const file = this.segFile(fp, n);
    if (await this.exists(file)) this.settle(fp, n, file);
    return p;
  }

  private settle(fp: string, n: number, file: string | Error): void {
    const key = `${fp}/${n}`;
    for (const w of this.waiters.get(key) ?? []) typeof file === "string" ? w.resolve(file) : w.reject(file);
    this.waiters.delete(key);
  }

  private binary(): Promise<string | null> {
    return this.opts.ffmpeg ? Promise.resolve(this.opts.ffmpeg) : findBinary("ffmpeg");
  }

  private graphOption: Promise<string> | null = null;

  /** Asked only when a graph is that long. */
  private graphFlag(ffmpeg: string): Promise<string> {
    this.graphOption ??= new Promise((resolve) => {
      execFile(ffmpeg, ["-hide_banner", "-version"], { env: childEnv() }, (_e, out) => resolve(graphFileFlag(String(out ?? ""))));
    });
    return this.graphOption;
  }

  private encoder(): Promise<EncodeChoice | null> {
    this.choice ??= (async () => {
      const ffmpeg = await this.binary();
      if (!ffmpeg) return null;
      const list = await new Promise<string>((resolve) => {
        execFile(ffmpeg, ["-hide_banner", "-encoders"], { env: childEnv() }, (e, out) => {
          if (e) this.choice = null; // ask again next time
          resolve(String(out ?? ""));
        });
      }).catch(() => ((this.choice = null), ""));
      const ask = (...args: string[]) => new Promise<string>((resolve) => {
        execFile(ffmpeg, ["-hide_banner", ...args], { env: childEnv() }, (_e, out) => resolve(String(out ?? "")));
      });
      const [version, noise] = await Promise.all([ask("-version"), ask("-h", "bsf=noise")]);
      return { encoder: /h264_videotoolbox/.test(list) && os.platform() === "darwin" ? "h264_videotoolbox" : "libx264", dropPackets: canDropPackets(version, noise) };
    })();
    return this.choice;
  }

  /** Kills the viewer's encoder and resolves once the process is gone (so the process count is real). */
  private stop(session: Session): Promise<void> {
    const run = session.run;
    if (!run) return Promise.resolve();
    session.run = undefined;
    run.killed = true;
    run.proc.kill("SIGKILL");
    return run.closed;
  }

  /** Releases a viewer: its encoder stops and its place is free. */
  private drop(session: Session): void {
    void this.stop(session);
    if (this.sessions.get(session.viewer) === session) this.sessions.delete(session.viewer);
    this.stats.sessions = this.sessions.size;
  }

  /** Call only inside `serial(session)`. */
  private async start(session: Session, round: LiveRound, first: number, window: number, asked = false): Promise<void> {
    await this.stop(session);
    if (this.sessions.get(session.viewer) !== session) return;
    const total = segmentsOf(round).length;
    while (first < total && (await this.exists(this.segFile(round.fp, first)))) first++;
    if (first >= total) return;
    let last = Math.min(total, first + Math.ceil(window / LIVE_LIMITS.segment));
    // bounded inputs and decoder weight per ffmpeg run (its memory): a shorter window where the layers are dense or moving
    const heavy = (a: number, b: number) => {
      const from = a * LIVE_LIMITS.segment, to = Math.min(round.duration, b * LIVE_LIMITS.segment);
      return inputCount(round, from, to) > LIVE_LIMITS.runInputs || runCost(round, from, to) > LIVE_LIMITS.runCost || audioInputCount(round, from, to) > AUDIO_LIMITS.inputs;
    };
    while (last > first + 1 && heavy(first, last)) last--;
    if (this.stats.runs >= this.maxProcs) throw new BusyError("the Mac is composing enough already");
    const ffmpeg = await this.binary();
    const choice = await this.encoder();
    if (!ffmpeg || !choice) throw new Error("ffmpeg is not available");
    const dir = path.join(this.opts.cacheDir, "runs", `${process.pid}-${randomBytes(6).toString("hex")}`);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.mkdir(path.join(this.opts.cacheDir, round.fp), { recursive: true, mode: 0o700 });
    const args = buildArgs(round, first, last, dir, choice);
    const gi = args.indexOf("-filter_complex");
    if (args[gi + 1].length > 100_000) {
      // a long graph (animated boxes) goes in a file: the argument list stays far under the system's limit
      await fs.writeFile(path.join(dir, "graph.txt"), args[gi + 1], { mode: 0o600 });
      args.splice(gi, 2, await this.graphFlag(ffmpeg), path.join(dir, "graph.txt"));
    }
    // checked for every run, right before it: the round was validated when it was opened, maybe hours ago
    if (!(await inputsAsValidated(round, first * LIVE_LIMITS.segment, Math.min(round.duration, last * LIVE_LIMITS.segment)))) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      this.drop(session);
      throw new Error("a file of this live version changed or was replaced since it was opened: open it again");
    }
    // closed, or the viewer left, while we were getting ready: start nothing
    if (this.closed || this.sessions.get(session.viewer) !== session) return void (await fs.rm(dir, { recursive: true, force: true }));
    // counted here, with nothing awaited until the run is counted too: others may have started while we got ready
    if (this.stats.runs >= this.maxProcs) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw new BusyError("the Mac is composing enough already");
    }
    let proc: ChildProcess;
    try {
      proc = spawn(ffmpeg, args, { env: childEnv(), stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      return this.notStarted(session, dir, e as NodeJS.ErrnoException);
    }
    // no pid: it never started (ENOENT, EMFILE, EAGAIN…) and only "error" will say why; unheard, it ends the server
    if (proc.pid === undefined) return this.notStarted(session, dir, await new Promise<NodeJS.ErrnoException>((r) => proc.once("error", r)));
    proc.on("error", () => undefined); // a later one (a failed kill) changes nothing: "close" settles the run
    try {
      if (proc.pid) os.setPriority(proc.pid, asked ? 10 : 14); // renders go first, then what a viewer waits for
    } catch { /* not allowed: keep the default */ }
    let closed!: () => void;
    const run: Run = { proc, fp: round.fp, first, last, next: first, dir, killed: false, timedOut: false, closed: new Promise((r) => (closed = r)) };
    // a stuck ffmpeg never keeps its place: killed after ~3 times the seconds it composes, however the player retries
    const seconds = Math.min(round.duration, last * LIVE_LIMITS.segment) - first * LIVE_LIMITS.segment;
    const limit = this.opts.runTimeout ? this.opts.runTimeout(seconds) : Math.max(10_000, 3000 * seconds);
    const watchdog = setTimeout(() => {
      run.timedOut = true;
      proc.kill("SIGKILL");
    }, limit);
    watchdog.unref();
    session.run = run;
    this.encoders.add(run);
    this.stats.runs++;
    this.stats.peakRuns = Math.max(this.stats.peakRuns, this.stats.runs);
    this.stats.started++;
    let buf = "";
    let err = "";
    // ffmpeg killed from outside closes the segment it was writing and lists it like any other. A listed segment is
    // kept only when it is known to be whole: ffmpeg already writes the next one, or it ended well.
    let held: number | null = null;
    let ended = false;
    let kept = Promise.resolve();
    const keep = (n: number) => {
      held = null;
      run.next = n + 1;
      const to = this.segFile(round.fp, n);
      const made = path.join(dir, `${n}.ts`);
      // written over in the run's own folder, then moved: `to` is never seen half written
      kept = kept.then(async () => fs.writeFile(made, evenCounters(await fs.readFile(made)))).then(() => fs.chmod(made, 0o600)).then(() => fs.rename(made, to)).then(() => {
        this.stats.segmentsMade++;
        this.settle(round.fp, n, to);
      }, (e: Error) => this.settle(round.fp, n, e));
    };
    const whenNextStarts = async (n: number) => {
      // the next file is opened right after the listing: a few short looks are enough
      for (let i = 0; i < 5 && !ended && held === n; i++) {
        if (await this.exists(path.join(dir, `${n + 1}.ts`))) {
          if (!ended && held === n) keep(n);
          return;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    proc.stderr!.on("data", (d) => (err = (err + String(d)).slice(-2000)));
    proc.stdout!.on("data", (d) => {
      buf += String(d);
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const name = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const m = /^(\d+)\.ts$/.exec(name);
        if (!m) continue;
        if (held !== null) keep(held);
        held = Number(m[1]);
        void whenNextStarts(held);
      }
    });
    proc.on("close", async (code) => {
      ended = true;
      clearTimeout(watchdog);
      if (code === 0 && !run.killed && held !== null) keep(held);
      await kept;
      this.stats.runs--;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      this.encoders.delete(run);
      this.trimSoon();
      if (run.killed) {
        // superseded by a seek: whoever still waits for its segments asks again (503, Retry-After)
        for (let n = run.next; n < run.last; n++) this.settle(round.fp, n, new BusyError("superseded"));
      } else if (code !== 0) {
        const failed = run.timedOut ? new BusyError("compose timed out") : new Error(`compose failed (exit ${code ?? proc.signalCode}): ${lastLine(err)}`);
        for (let n = run.next; n < run.last; n++) this.settle(round.fp, n, failed);
        session.run = undefined;
        this.drop(session); // a failed composition frees the viewer's place at once
      } else if (session.run === run) {
        session.run = undefined;
        this.continueAfter(session, round, run.last);
      }
      closed();
    });
  }

  /** ffmpeg never started: nothing runs, the viewer's place is free and the request says why. */
  private async notStarted(session: Session, dir: string, e: NodeJS.ErrnoException): Promise<never> {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    this.drop(session);
    const why = `could not start ffmpeg (${e.code ?? e.message})`;
    // a computer out of processes or file handles for a moment: the player asks again
    throw e.code === "EAGAIN" || e.code === "EMFILE" || e.code === "ENFILE" ? new BusyError(why) : new Error(why);
  }

  /** Keeps composing ahead while the viewer watches, up to LIVE_LIMITS.ahead seconds past the last asked segment. */
  private continueAfter(session: Session, round: LiveRound, from?: number): void {
    if (session.run) return;
    if (this.now() - session.seen > this.idle || this.sessions.get(session.viewer) !== session) return;
    const next = from ?? session.lastN + 1;
    if ((next - session.lastN) * LIVE_LIMITS.segment > LIVE_LIMITS.ahead) return;
    void this.serial(session, async () => {
      if (!session.run) await this.start(session, round, next, LIVE_LIMITS.window);
    }).catch(() => undefined);
  }

  /** Drops viewers that asked for nothing for `idleMs` (their encoder stops). */
  sweep(): void {
    const t = this.now();
    for (const [id, s] of this.sessions) if (t - s.seen > this.idle) {
      void this.stop(s);
      this.sessions.delete(id);
    }
    this.stats.sessions = this.sessions.size;
  }

  /**
   * A segment as fragmented MP4 (stream copy, next to the .ts, made once). It is an ffmpeg process like the others: it
   * counts in the cap (it waits a moment for a place, then asks the player to try again).
   */
  remux(ts: string): Promise<string> {
    const out = ts.replace(/\.ts$/, ".mp4");
    let p = this.remuxing.get(out);
    if (!p) {
      p = (async () => {
        if (await this.used(out)) return out;
        const ffmpeg = await this.binary();
        if (!ffmpeg) throw new Error("ffmpeg is not available");
        const choice = await this.encoder();
        for (let waited = 0; this.stats.runs >= this.maxProcs; waited += 25) {
          if (waited >= 5000) throw new BusyError("the Mac is composing enough already");
          await new Promise((r) => setTimeout(r, 25));
        }
        this.stats.runs++;
        this.stats.peakRuns = Math.max(this.stats.peakRuns, this.stats.runs);
        try {
          const tmp = `${out}.${randomBytes(4).toString("hex")}.part`;
          const args = [...remuxArgs(ts, choice?.dropPackets === true), "-f", "mp4", `file:${tmp}`];
          try {
            // SIGKILL: a process that ignores SIGTERM would keep its place for ever
            await new Promise<void>((resolve, reject) => {
              if (this.closed) return reject(new BusyError("closing"));
              const proc = execFile(ffmpeg, args, { timeout: this.opts.remuxTimeout ?? 20_000, killSignal: "SIGKILL", env: childEnv() }, (err, _out, stderr) => {
                this.remuxers.delete(proc);
                if (!err) resolve();
                else reject(err.killed ? new BusyError("remux timed out") : new Error(`remux failed (exit ${err.code ?? err.signal}): ${lastLine(String(stderr))}`));
              });
              this.remuxers.add(proc);
            });
            await fs.chmod(tmp, 0o600);
            await fs.rename(tmp, out);
            this.trimSoon();
          } finally {
            await fs.rm(tmp, { force: true }); // gone already when it was renamed
          }
        } finally {
          this.stats.runs--;
        }
        return out;
      })().finally(() => this.remuxing.delete(out));
      this.remuxing.set(out, p);
    }
    return p;
  }
  private remuxing = new Map<string, Promise<string>>();

  private trimming?: Promise<void>;
  private trimmedAt = 0;

  /** `trim`, at most every 15 s. */
  private trimSoon(): void {
    if (this.closed || Date.now() - this.trimmedAt < 15_000) return;
    void this.trim().catch(() => undefined);
  }

  /**
   * Keeps the segment cache under `cacheBytes`: the least recently used files go first. What is being served stays:
   * anything used in the last 30 s and the stretch each viewer is on (a little behind and all that is composed ahead).
   */
  trim(): Promise<void> {
    this.trimmedAt = Date.now();
    this.trimming ??= this.trimNow().finally(() => (this.trimming = undefined));
    return this.trimming;
  }

  private async trimNow(): Promise<void> {
    const cap = this.opts.cacheBytes ?? LIVE_LIMITS.cacheBytes;
    const files: { file: string; fp: string; n: number; size: number; t: number }[] = [];
    for (const fp of await fs.readdir(this.opts.cacheDir).catch(() => [] as string[])) {
      if (!FP.test(fp)) continue;
      for (const name of await fs.readdir(path.join(this.opts.cacheDir, fp)).catch(() => [] as string[])) {
        const m = /^(\d+)\.(ts|mp4)$/.exec(name);
        const file = path.join(this.opts.cacheDir, fp, name);
        const st = m && (await fs.stat(file).catch(() => null));
        if (m && st) files.push({ file, fp, n: Number(m[1]), size: st.size, t: st.mtimeMs });
      }
    }
    let total = files.reduce((sum, x) => sum + x.size, 0);
    const reach = Math.ceil((LIVE_LIMITS.ahead + LIVE_LIMITS.window) / LIVE_LIMITS.segment);
    const watched = (x: { fp: string; n: number }) => [...this.sessions.values()].some((s) => s.fp === x.fp && x.n >= s.lastN - 2 && x.n <= s.lastN + reach);
    for (const x of files.sort((a, b) => a.t - b.t)) {
      if (total <= cap) break;
      if (Date.now() - x.t < 30_000 || watched(x)) continue;
      await fs.rm(x.file, { force: true });
      total -= x.size;
    }
  }

  /** Keeps the newest `keepRounds` round folders of the cache. */
  private async prune(): Promise<void> {
    const keep = this.opts.keepRounds ?? 8;
    const names = await fs.readdir(this.opts.cacheDir).catch(() => [] as string[]);
    const dirs = await Promise.all(names.filter((n) => /^[a-f0-9]{24}$/.test(n)).map(async (n) => ({ n, t: (await fs.stat(path.join(this.opts.cacheDir, n)).catch(() => null))?.mtimeMs ?? 0 })));
    for (const d of dirs.sort((a, b) => b.t - a.t).slice(keep)) if (!this.rounds.has(d.n)) await fs.rm(path.join(this.opts.cacheDir, d.n), { recursive: true, force: true });
  }

  /** Stops every ffmpeg this engine started and resolves once the encoders are gone and their folders removed. */
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.timer);
    this.sessions.clear();
    for (const p of this.remuxers) p.kill("SIGKILL");
    const runs = [...this.encoders];
    for (const run of runs) {
      run.killed = true;
      run.proc.kill("SIGKILL");
    }
    await Promise.all(runs.map((r) => r.closed));
    for (const key of [...this.waiters.keys()]) {
      for (const w of this.waiters.get(key) ?? []) w.reject(new BusyError("closing"));
      this.waiters.delete(key);
    }
  }
}

// ------------------------------------------------------------------- routes --

export interface LiveRouteOptions {
  root: string;
  cacheDir: string;
  engine?: LiveEngine;
  /** BL-169 C1: round folders open as versions of the normal review page */
  registry?: Registry;
  /** receives the function the review bundle uses to add `live` for a round version (owner and local only) */
  onBundle?: (liveOf: (entry: RegistryEntry) => Promise<LiveInfo | null>) => void;
  /** receives what the other routes need of a round: open one (the project page) and its audio file (the waveform) */
  onRounds?: (rounds: LiveRounds) => void;
}
export interface LiveRounds {
  /** `rel`: the folder, relative to the root */
  open(rel: string): Promise<OpenedRound | RefusedRound>;
  /** the round's mix when it starts with the video (only then do its peaks line up), else null */
  audioOf(dirAbs: string): Promise<string | null>;
  /** BL-174: one audio track of the round and the seconds the round lasts, else null */
  trackOf(dirAbs: string, id: string): Promise<{ track: LiveTrack; duration: number } | null>;
}
export interface OpenedRound { entry: RegistryEntry; carried: number; info: LiveInfo }
export interface RefusedRound { status: number; error: string; problems?: string[] }
/** What the review page needs to play a round version. */
export interface LiveInfo { fp: string; playlist: string; segment: number; warnings: string[]; options?: { id: string; label: string; value: boolean }[]; tracks?: LiveTrackView[] }

const FP = /^[a-f0-9]{24}$/;
export const ROUND_FOLDER = /^.+_v\d{2,4}\.round$/;
const VIEWER = /^[a-f0-9]{16}$/;

/**
 * Is `review/`, or the review folder in it, a symlink to outside the project of `roundDir` (the nearest folder above it
 * with a project manifest, up to the root; without one, the folder that holds the round)? Writing through it would put
 * this review in another project's files. A link that leads nowhere counts.
 */
async function leavesProject(rootReal: string, roundDir: string, reviewDir: string): Promise<boolean> {
  const links = [];
  for (const p of [path.dirname(reviewDir), reviewDir]) if ((await fs.lstat(p).catch(() => null))?.isSymbolicLink()) links.push(p);
  if (!links.length) return false;
  let project = path.dirname(roundDir);
  for (let dir = project; ; dir = path.dirname(dir)) {
    const found = await Promise.all(MANIFEST_FILES.map((name) => fs.stat(path.join(dir, name)).then((st) => st.isFile(), () => false)));
    if (found.some(Boolean)) {
      project = dir;
      break;
    }
    if (dir === rootReal || path.dirname(dir) === dir) break;
  }
  const real = await Promise.all(links.map((p) => fs.realpath(p).catch(() => null)));
  return real.some((to) => to === null || (to !== project && !to.startsWith(project + path.sep)));
}

export function mountLiveRoutes(app: Express, opts: LiveRouteOptions): LiveEngine {
  const engine = opts.engine ?? new LiveEngine({ cacheDir: opts.cacheDir });
  const route = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => {
    // owner and local only; the capability check already refuses reviewers, this is the second lock
    if (res.locals.principal === "reviewer") return void res.status(403).json({ error: "forbidden" });
    fn(req, res).catch(next);
  };
  const bad = (res: Response, status: number, error: string) => res.status(status).json({ error });

  type Loaded = { round: LiveRound } | { status: number; error: string; problems?: string[] };
  /** The round of a folder under the root: its manifest checked like an attachment, then validated. */
  // validated rounds by manifest file stamp; a hit is used while none of the round's files changed either
  const loaded = new Map<string, { stamp: string; got: Promise<Loaded> }>();
  const stampOf = (st: { size: number; mtimeMs: number; ino: number; ctimeMs: number }) => [st.size, st.mtimeMs, st.ino, st.ctimeMs].join("\u0000");
  const filesSame = async (round: LiveRound): Promise<boolean> => {
    const files = filesOf.get(round) ?? [];
    for (let i = 0; i < files.length; i += 64) {
      const ok = await Promise.all(files.slice(i, i + 64).map(async ([abs, id]) => fs.stat(abs).then((st) => id.endsWith(`\u0000${st.size}\u0000${Math.floor(st.mtimeMs)}`), () => false)));
      if (!ok.every(Boolean)) return false;
    }
    return true;
  };
  const load = async (rel: string): Promise<Loaded> => {
    const where = await safeResolve(opts.root, rel);
    if (!rel || !where.ok) return { status: where.ok ? 400 : where.status, error: where.ok ? "dir is required" : where.reason };
    const c = await checkAttachment(where.abs, "manifest.json");
    if (!c.ok) return { status: c.status, error: `manifest.json: ${c.reason}` };
    const st = await fs.stat(c.abs);
    const stamp = stampOf(st);
    const hit = loaded.get(c.abs);
    if (hit && hit.stamp === stamp) {
      const got = await hit.got;
      if (!("round" in got) || (await filesSame(got.round))) return got;
    }
    const got = read(c.abs, where.abs, st.size);
    loaded.set(c.abs, { stamp, got });
    while (loaded.size > 16) loaded.delete(loaded.keys().next().value as string);
    const out = await got;
    if (!("round" in out) && loaded.get(c.abs)?.got === got) loaded.delete(c.abs); // a refusal is shared while in flight, then read again (a missing file may appear)
    return out;
  };
  const read = async (manifestAbs: string, dirAbs: string, size: number): Promise<Loaded> => {
    if (size > LIVE_LIMITS.manifestBytes) return { status: 422, error: "manifest.json is too large" };
    let raw: unknown;
    try {
      raw = JSON.parse(await fs.readFile(manifestAbs, "utf8"));
    } catch {
      return { status: 422, error: "manifest.json is not valid JSON" };
    }
    try {
      return { round: await parseManifest(raw, dirAbs) };
    } catch (e) {
      if (e instanceof ManifestError) return { status: 422, error: "invalid manifest", problems: e.problems };
      throw e;
    }
  };
  // the comparison of two rounds, cached by their fingerprints (a round never changes under its fingerprint)
  const changesCache = new Map<string, RoundChangesView>();
  const compared = (previous: string, before: LiveRound, after: LiveRound): RoundChangesView => {
    const key = `${previous}\u0000${before.fp}\u0000${after.fp}`;
    let v = changesCache.get(key);
    if (!v) {
      v = changesView(previous, shapeOfRound(before), shapeOfRound(after));
      changesCache.set(key, v);
      while (changesCache.size > 32) changesCache.delete(changesCache.keys().next().value as string);
    }
    return v;
  };
  const dirOf = (req: Request) => (typeof req.query.dir === "string" ? req.query.dir.replace(/\/+$/, "") : "");

  app.get("/api/live", route(async (req, res) => {
    const got = await load(dirOf(req));
    if (!("round" in got)) return res.status(got.status).json({ error: got.error, ...(got.problems ? { problems: got.problems } : {}) });
    const round = withOptions(got.round, null); // the trial page has no checkboxes: the defaults
    engine.register(round);
    res.setHeader("Cache-Control", "no-store");
    res.json({ fp: round.fp, duration: round.duration, size: round.size, fps: round.fps, segment: LIVE_LIMITS.segment, playlist: `/media/live/${round.fp}/VIEWER/index.m3u8`, warnings: round.warnings });
  }));

  // BL-168: what changed since the previous round folder of the same series
  app.get("/api/live/changes", route(async (req, res) => {
    const rel = dirOf(req);
    const got = await load(rel);
    if (!("round" in got)) return res.status(got.status).json({ error: got.error });
    res.setHeader("Cache-Control", "no-store");
    const previous = await previousRoundDir(opts.root, rel);
    const before = previous ? await load(previous) : null;
    const view: RoundChangesView = !previous ? { previous: null, reason: "no_previous", spans: [] }
      : !before || !("round" in before) ? { previous, reason: "no_timeline", spans: [] }
      : compared(previous, before.round, got.round);
    res.json(view);
  }));

  // BL-169 C1: a round folder opened as a version of the normal review page
  // paths under the root are real ones: compare them with the real root (it may be reached through a link)
  const relOf = async (abs: string) => path.relative(await fs.realpath(opts.root), abs).split(path.sep).join("/");
  const info = (round: LiveRound): LiveInfo => ({ fp: round.fp, playlist: `/media/live/${round.fp}/VIEWER/index.m3u8`, segment: LIVE_LIMITS.segment, warnings: round.warnings });
  /** BL-170: the picture of the round for the choice stored with its review, registered to be played */
  const chosenInfo = async (round: LiveRound, reviewDir: string): Promise<LiveInfo> => {
    const declared = Object.fromEntries((round.options ?? []).map((o) => [o.id, o.default]));
    const stored = await readOptionsState(reviewDir);
    const state = JSON.stringify(stored.declared) === JSON.stringify(declared) ? stored : await declareOptions(reviewDir, declared);
    const values = optionValues(state);
    const { volumes } = await declareVolumes(reviewDir, round.tracks?.map((t) => t.id) ?? null);
    const variant = withVolumes(withOptions(round, values), volumes);
    engine.register(variant);
    const options = round.options ? { options: round.options.map((o) => ({ id: o.id, label: o.label, value: values![o.id]! })) } : {};
    return { ...info(variant), ...options, ...(round.tracks ? { tracks: await trackViews(round, variant, volumes) } : {}) };
  };
  /** BL-174: the tracks as the page lists them: all of them, `on` when the choice sums it */
  const trackViews = async (round: LiveRound, variant: LiveRound, volumes: Record<string, number>): Promise<LiveTrackView[]> => {
    const waveform = (await findBinary("ffmpeg")) !== null;
    const summed = new Set(variant.tracks!.map((t) => t.id));
    return round.tracks!.map((t) => ({
      id: t.id, label: t.label, on: summed.has(t.id), waveform, volume: volumeValue(volumes, t.id),
      clips: t.clips.filter((c) => c.start < round.duration).map((c) => ({ start: c.start, end: Math.min(c.end, round.duration) })),
    }));
  };
  opts.onBundle?.(async (entry) => {
    if (!(await fs.stat(entry.videoPath).then((st) => st.isDirectory(), () => false))) return null;
    const got = await load(await relOf(entry.videoPath));
    if (!("round" in got)) return null;
    return chosenInfo(got.round, entry.reviewDir);
  });
  if (opts.registry) {
    const registry = opts.registry;
    const open = async (rel: string): Promise<OpenedRound | RefusedRound> => {
      // only `<series>_vNN.round` is a version; anything else would take a review folder by its name
      if (!ROUND_FOLDER.test(path.posix.basename(rel))) return { status: 400, error: "the folder must be named <name>_vNN.round" };
      const got = await load(rel);
      if (!("round" in got)) return got;
      const { round } = got;
      // the rule holds for the folder itself, not only for the name it was asked by (a link)
      if (!ROUND_FOLDER.test(path.basename(round.dir))) return { status: 400, error: "the folder must be named <name>_vNN.round" };
      // the review is written next to it: never through a link that leaves the root, the project, or leads nowhere
      const reviewDir = reviewDirForVideo(round.dir);
      const inside = await safeResolve(opts.root, await relOf(reviewDir), { mustExist: false });
      if (!inside.ok || (await leavesProject(await fs.realpath(opts.root), round.dir, reviewDir))) return { status: 403, error: "the review folder of this live version leads outside the project (symlink)" };
      // `piece_v02.round` and `piece_v02.mp4` share one review folder: openReview refuses the second one (409)
      // the same preparation as a video's: sidecars beside the folder, script, comments of the previous version
      let carried = 0;
      const entry = await registry.registerRound(round.dir, async () => {
        const first = !(await reviewExists(reviewDir));
        const manifest = path.join(round.dir, "manifest.json");
        carried = (await prepareReview(round.dir, { round: { duration: round.duration, fps: round.fps, width: round.size[0], height: round.size[1], manifest, timeline: timelineOfRound(round) } })).carried;
        // BL-170: a new version starts with what was chosen on the one before it
        if (first && round.options) await declareOptions(reviewDir, Object.fromEntries(round.options.map((o) => [o.id, o.default])), await chosenBefore(round.dir));
        // BL-176: and with the volumes set before it, whatever its own audio is
        if (first) await declareVolumes(reviewDir, round.tracks?.map((t) => t.id) ?? null, await volumesBefore(round.dir));
      });
      return { entry, carried, info: await chosenInfo(round, entry.reviewDir) };
    };
    opts.onRounds?.({
      open,
      audioOf: async (dirAbs) => {
        const got = await load(await relOf(dirAbs));
        return "round" in got && got.round.audio?.start === 0 ? got.round.audio.file : null;
      },
      trackOf: async (dirAbs, id) => {
        const got = await load(await relOf(dirAbs));
        const track = "round" in got ? got.round.tracks?.find((t) => t.id === id) : undefined;
        return "round" in got && track ? { track, duration: got.round.duration } : null;
      },
    });
    // BL-170: the owner's toggle (owner and local: the capability check and `route` both refuse a reviewer)
    app.post("/api/reviews/:rid/options", express.json({ limit: "4kb" }), route(async (req, res) => {
      const entry = registry.get((req.params as { rid: string }).rid);
      if (!entry || !entry.videoPath.endsWith(".round")) return bad(res, 404, "not a live version");
      const { id, value } = (req.body ?? {}) as { id?: unknown; value?: unknown };
      if (typeof id !== "string" || typeof value !== "boolean") return bad(res, 400, "id and value (true or false) are required");
      const got = await load(await relOf(entry.videoPath));
      if (!("round" in got)) return bad(res, got.status, got.error);
      if (!got.round.options?.some((o) => o.id === id)) return bad(res, 400, "this version has no such option");
      await chosenInfo(got.round, entry.reviewDir);
      await setOption(entry.reviewDir, id, value);
      res.json(await chosenInfo(got.round, entry.reviewDir));
    }));
    // BL-176: the owner's volume of one track
    app.post("/api/reviews/:rid/volumes", express.json({ limit: "4kb" }), route(async (req, res) => {
      const entry = registry.get((req.params as { rid: string }).rid);
      if (!entry || !entry.videoPath.endsWith(".round")) return bad(res, 404, "not a live version");
      const { id, db } = (req.body ?? {}) as { id?: unknown; db?: unknown };
      if (typeof id !== "string" || typeof db !== "number" || !Number.isInteger(db) || db < VOLUME_MIN || db > VOLUME_MAX) {
        return bad(res, 400, `id and db (a whole number from ${VOLUME_MIN} to ${VOLUME_MAX}) are required`);
      }
      const got = await load(await relOf(entry.videoPath));
      if (!("round" in got)) return bad(res, got.status, got.error);
      if (!got.round.tracks?.some((t) => t.id === id)) return bad(res, 400, "this version has no such track");
      await chosenInfo(got.round, entry.reviewDir);
      await setVolume(entry.reviewDir, id, db);
      res.json(await chosenInfo(got.round, entry.reviewDir));
    }));
    app.post("/api/live/review", route(async (req, res) => {
      const got = await open(dirOf(req));
      if (!("entry" in got)) return res.status(got.status).json({ error: got.error, ...(got.problems ? { problems: got.problems } : {}) });
      res.json({ rid: got.entry.rid, carried: got.carried, ...got.info });
    }));
  }

  app.get("/media/live/:fp/:viewer/:file", route(async (req, res) => {
    const { fp, viewer, file } = req.params as Record<string, string>;
    if (!FP.test(fp) || !VIEWER.test(viewer)) return bad(res, 400, "invalid address");
    const round = engine.round(fp);
    if (!round) return bad(res, 404, "unknown live version (open it again)");
    if (file === "index.m3u8") {
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-store");
      return res.send(playlist(round));
    }
    const m = /^(\d{1,5})\.(ts|mp4)$/.exec(file);
    if (!m) return bad(res, 404, "not found");
    try {
      const ts = await engine.segment(fp, viewer, Number(m[1]));
      // BL-169 C1: browsers without native HLS (desktop Chrome) append fragmented MP4 to MSE; the same segment, remuxed
      const abs = m[2] === "mp4" ? await engine.remux(ts) : ts;
      res.setHeader("Content-Type", m[2] === "mp4" ? "video/mp4" : "video/mp2t");
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.send(await fs.readFile(abs));
    } catch (e) {
      if (e instanceof BusyError) return res.status(503).setHeader("Retry-After", "1").json({ error: e.message });
      if (e instanceof RangeError) return bad(res, 404, "not found");
      const why = lastLine((e as Error).message);
      process.stderr.write(`frameback: live segment ${file}: ${why}\n`);
      return bad(res, 500, why);
    }
  }));

  app.get("/live", route(async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.type("html").send(LIVE_PAGE);
  }));
  app.get("/live/app.js", route(async (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.type("application/javascript").send(LIVE_SCRIPT);
  }));
  return engine;
}
