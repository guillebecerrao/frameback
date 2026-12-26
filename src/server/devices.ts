/**
 * Paired devices (EP-005 R1, BL-065): a stable, revocable owner credential for the owner's own phone and other computers.
 *
 * - `frameback devices pair` (local only: it writes this user's file) creates a one-time pairing code (256 bits, valid
 *   10 min, single use) and prints a link `http://<host>:<port>/pair?code=…` on stderr.
 * - Opening it on the device answers a small page that sets the `frameback_device` cookie: a device token (256 bits),
 *   HttpOnly, SameSite=Strict, Path=/, valid 7 days (configurable). The device is the `owner` principal (EP-006 §9).
 * - The registry is GLOBAL for the user: `$FRAMEBACK_HOME/devices.json` (default `~/.frameback/`, 0600, dir 0700). Every
 *   Frameback server of this Mac reads it, so a paired device enters 4747, 4748, a new server or the same one after a
 *   restart without a new link. On disk there is only the SHA-256 of each token and pairing code, never the secret.
 * - `devices revoke` edits the file; servers re-read it when it changes (stat per request), so a revoked device gets 401
 *   on its next request, no restart.
 *
 * One cookie name for every server on purpose: cookies ignore ports, but the value is the same device token valid
 * everywhere, so two servers writing it never conflict (unlike the per-process keys of BL-084).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { withFileLock, writePrivateJson } from "./home-file.js";

export const DEVICE_COOKIE = "frameback_device";
export const DEVICES_FILE = "devices.json";
export const DEFAULT_DEVICE_TTL_DAYS = 7;
export const MAX_DEVICE_TTL_DAYS = 90;
export const PAIRING_TTL_MS = 10 * 60_000;
export const MAX_DEVICES = 20;
/** pending (unused, unexpired) pairing codes kept at once; the oldest is dropped beyond this */
export const MAX_PENDING_PAIRINGS = 10;
/** lastSeen is written at most this often per device and process (it is informative, not a security control) */
const LAST_SEEN_EVERY_MS = 10 * 60_000;
const NAME_MAX = 60;

/** `$FRAMEBACK_HOME`, or `~/.frameback`. */
export function framebackHome(env: NodeJS.ProcessEnv = process.env): string {
  const v = env.FRAMEBACK_HOME?.trim();
  return v ? path.resolve(v) : path.join(os.homedir(), ".frameback");
}

/** Device lifetime in days from `FRAMEBACK_DEVICE_TTL_DAYS` or a `--days` value (default 7, max 90). */
export function parseDeviceTtlDays(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_DEVICE_TTL_DAYS;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_DEVICE_TTL_DAYS) {
    throw new Error(`device lifetime must be a number of days above 0 and at most ${MAX_DEVICE_TTL_DAYS} (got '${value}')`);
  }
  return n;
}

export interface DeviceRecord {
  /** public id for `devices revoke <id>` */
  id: string;
  name: string;
  /** hex SHA-256 of the device token */
  tokenHash: string;
  created: string;
  lastSeen: string | null;
  expires: string;
}

interface PairingRecord {
  /** hex SHA-256 of the pairing code */
  hash: string;
  created: string;
  expires: string;
  /** name chosen at `devices pair --name`, else derived from the device's User-Agent */
  name?: string;
  /** lifetime of the device this pairing creates */
  ttlDays: number;
}

interface DevicesFile {
  version: 1;
  devices: DeviceRecord[];
  pairings: PairingRecord[];
}

/** What `devices list` and tests see (no hashes). */
export type DeviceInfo = Omit<DeviceRecord, "tokenHash">;

export type PairResult =
  | { ok: true; token: string; device: DeviceInfo; maxAgeSeconds: number }
  | { ok: false; reason: "invalid" | "too_many" };

export type VerifyResult = { ok: true; device: DeviceInfo } | { ok: false; reason: "unknown" | "expired" };

const sha256hex = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");
const empty = (): DevicesFile => ({ version: 1, devices: [], pairings: [] });
const info = ({ tokenHash: _h, ...rest }: DeviceRecord): DeviceInfo => rest;

/** Constant-time: is hex digest `a` equal to `b`? Both are fixed-length SHA-256 hex strings. */
function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === 32 && y.length === 32 && timingSafeEqual(x, y);
}

/** The entry whose hash equals sha256(secret); every entry is compared (no early exit on a hit). */
function findByHash<T>(list: T[], hashOf: (t: T) => string, secret: unknown): T | undefined {
  if (typeof secret !== "string" || secret.length === 0 || secret.length > 1024) return undefined;
  const h = sha256hex(secret);
  let hit: T | undefined;
  for (const item of list) if (sameHash(hashOf(item), h) && !hit) hit = item;
  return hit;
}

/** A short readable name for a device from its User-Agent (never stored verbatim). */
export function deviceNameFrom(userAgent: string | undefined): string {
  const ua = userAgent ?? "";
  const kind = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Macintosh|Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /Linux/.test(ua) ? "Linux" : "device";
  return kind;
}

/** Device name as stored: printable, trimmed, ≤ 60 chars. */
export function cleanDeviceName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const v = name.normalize("NFC").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, NAME_MAX);
  return v || "device";
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
const HEX64 = /^[0-9a-f]{64}$/;

/** Parse the file leniently: malformed entries are dropped, a malformed file is empty (fail closed: nobody is paired). */
function parseFile(text: string): DevicesFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return empty();
  }
  if (!isRecord(raw)) return empty();
  const devices = (Array.isArray(raw.devices) ? raw.devices : []).filter(
    (d): d is DeviceRecord => isRecord(d) && typeof d.id === "string" && typeof d.name === "string" && typeof d.tokenHash === "string" && HEX64.test(d.tokenHash) && typeof d.created === "string" && typeof d.expires === "string" && !Number.isNaN(Date.parse(d.expires)),
  ).map((d) => ({ id: d.id, name: d.name, tokenHash: d.tokenHash, created: d.created, lastSeen: typeof d.lastSeen === "string" ? d.lastSeen : null, expires: d.expires }));
  const pairings = (Array.isArray(raw.pairings) ? raw.pairings : []).filter(
    (p): p is PairingRecord => isRecord(p) && typeof p.hash === "string" && HEX64.test(p.hash) && typeof p.expires === "string" && !Number.isNaN(Date.parse(p.expires)) && typeof p.ttlDays === "number",
  ).map((p) => ({ hash: p.hash, created: String(p.created ?? ""), expires: p.expires, ttlDays: p.ttlDays, ...(typeof p.name === "string" ? { name: p.name } : {}) }));
  return { version: 1, devices, pairings };
}

export class DeviceLimitError extends Error {
  constructor() {
    super(`there are already ${MAX_DEVICES} paired devices; remove one first (frameback devices list / revoke <id>)`);
  }
}

/**
 * The user's device registry. Reads are cached by the file's identity (ino, size, mtime) and re-checked with one `stat`
 * per call, so another process's write (a `revoke`, a pairing redeemed on another server) is seen on the next request.
 * Writes take a lock file (`devices.json.lock`, O_EXCL) and replace the file atomically (tmp + rename, 0600).
 */
export class DeviceStore {
  readonly file: string;
  private cache: { key: string; data: DevicesFile } | undefined;
  private seenWritten = new Map<string, number>();

  constructor(readonly home: string = framebackHome(), private readonly now: () => number = () => Date.now()) {
    this.file = path.join(home, DEVICES_FILE);
  }

  private async read(): Promise<DevicesFile> {
    let st;
    try {
      st = await fs.stat(this.file);
    } catch {
      this.cache = undefined;
      return empty();
    }
    const key = `${st.ino}:${st.size}:${st.mtimeMs}`;
    if (this.cache?.key === key) return this.cache.data;
    const text = await fs.readFile(this.file, "utf8").catch(() => "");
    const data = parseFile(text);
    this.cache = { key, data };
    return data;
  }

  /** Read-modify-write under the lock; expired devices and pairings are pruned on every write. */
  private async update<T>(fn: (data: DevicesFile) => T): Promise<T> {
    return withFileLock(this.file, async () => {
      this.cache = undefined;
      const data = structuredClone(await this.read());
      const t = this.now();
      data.devices = data.devices.filter((d) => Date.parse(d.expires) > t);
      data.pairings = data.pairings.filter((p) => Date.parse(p.expires) > t);
      const result = fn(data);
      await writePrivateJson(this.file, data);
      this.cache = undefined;
      return result;
    });
  }

  /** New one-time pairing code (returned once, stored hashed). */
  async createPairing(opts: { name?: string; ttlDays?: number } = {}): Promise<{ code: string; expiresAt: number; ttlDays: number }> {
    const ttlDays = opts.ttlDays ?? DEFAULT_DEVICE_TTL_DAYS;
    if (!(ttlDays > 0 && ttlDays <= MAX_DEVICE_TTL_DAYS)) throw new Error(`device lifetime must be above 0 and at most ${MAX_DEVICE_TTL_DAYS} days`);
    const code = randomBytes(32).toString("base64url");
    const t = this.now();
    const expiresAt = t + PAIRING_TTL_MS;
    await this.update((data) => {
      if (data.devices.length >= MAX_DEVICES) throw new DeviceLimitError();
      data.pairings.push({ hash: sha256hex(code), created: new Date(t).toISOString(), expires: new Date(expiresAt).toISOString(), ttlDays, ...(opts.name ? { name: cleanDeviceName(opts.name) } : {}) });
      data.pairings = data.pairings.slice(-MAX_PENDING_PAIRINGS);
    });
    return { code, expiresAt, ttlDays };
  }

  /**
   * Redeem a pairing code: single use (removed under the lock, so two servers cannot both redeem it), then a new device
   * token. Unknown, used or expired codes are all `invalid`; more than 20 devices is `too_many` (the code stays usable).
   */
  async redeem(code: unknown, userAgent?: string): Promise<PairResult> {
    if (typeof code !== "string" || code.length === 0 || code.length > 1024) return { ok: false, reason: "invalid" };
    // cheap pre-check without the lock: a wrong code never writes the file
    const current = await this.read();
    const t0 = this.now();
    if (!findByHash(current.pairings.filter((p) => Date.parse(p.expires) > t0), (p) => p.hash, code)) return { ok: false, reason: "invalid" };
    return this.update((data): PairResult => {
      const pairing = findByHash(data.pairings, (p) => p.hash, code);
      if (!pairing) return { ok: false, reason: "invalid" };
      if (data.devices.length >= MAX_DEVICES) return { ok: false, reason: "too_many" };
      data.pairings = data.pairings.filter((p) => p !== pairing);
      const token = randomBytes(32).toString("base64url");
      const t = this.now();
      const expires = t + pairing.ttlDays * 86_400_000;
      let id = `d-${randomBytes(4).toString("hex")}`;
      while (data.devices.some((d) => d.id === id)) id = `d-${randomBytes(4).toString("hex")}`;
      const rec: DeviceRecord = { id, name: pairing.name ?? deviceNameFrom(userAgent), tokenHash: sha256hex(token), created: new Date(t).toISOString(), lastSeen: new Date(t).toISOString(), expires: new Date(expires).toISOString() };
      data.devices.push(rec);
      return { ok: true, token, device: info(rec), maxAgeSeconds: Math.max(1, Math.floor((expires - t) / 1000)) };
    });
  }

  /** Is `token` a paired, unexpired device? Re-reads the file when it changed (revocation is immediate). */
  async verify(token: unknown): Promise<VerifyResult> {
    const data = await this.read();
    const d = findByHash(data.devices, (x) => x.tokenHash, token);
    if (!d) return { ok: false, reason: "unknown" };
    const t = this.now();
    if (Date.parse(d.expires) <= t) return { ok: false, reason: "expired" };
    const last = this.seenWritten.get(d.id) ?? (d.lastSeen ? Date.parse(d.lastSeen) : 0);
    if (t - last >= LAST_SEEN_EVERY_MS) {
      this.seenWritten.set(d.id, t);
      // informative only; never blocks or fails the request
      void this.update((f) => {
        const x = f.devices.find((y) => y.id === d.id);
        if (x) x.lastSeen = new Date(t).toISOString();
      }).catch(() => undefined);
    }
    return { ok: true, device: info(d) };
  }

  /** Paired, unexpired devices (no hashes). */
  async list(): Promise<DeviceInfo[]> {
    const t = this.now();
    return (await this.read()).devices.filter((d) => Date.parse(d.expires) > t).map(info);
  }

  /** Remove one device by id; false when there is none. */
  async revoke(id: string): Promise<boolean> {
    return this.update((data) => {
      const before = data.devices.length;
      data.devices = data.devices.filter((d) => d.id !== id);
      return data.devices.length < before;
    });
  }

  /** Remove every device and every pending pairing code; returns how many devices were removed. */
  async revokeAll(): Promise<number> {
    return this.update((data) => {
      const n = data.devices.length;
      data.devices = [];
      data.pairings = [];
      return n;
    });
  }
}
