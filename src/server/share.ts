/**
 * `--share`: let another computer on a private network (Tailscale, home/office wifi) review, gated by a per-process key.
 *
 * Principle: whoever has the link can REVIEW (watch, comment, submit) and nothing else. Everything that receives a
 * path or changes the server stays with the trusted local client (see `isTrustedLocal`). See SECURITY.md.
 */
import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import { childEnv } from "../core/index.js";

/**
 * Cookie names are `<base>_<cookieId>`: cookies ignore ports, so two Frameback servers on the same host (4748 and 4749)
 * would otherwise overwrite each other's cookie, and the loser would clear it, count a failed attempt and answer 401
 * (BL-084). `cookieId` is random per process (not the port: behind a published container port or a proxy two servers
 * can listen on the same inner port), so a cookie of another server or of an earlier run has another name and is
 * simply ignored.
 */
export const SHARE_COOKIE = "frameback_key";
/**
 * Cookie of the owner principal (EP-006 §9): HttpOnly, SameSite=Strict, same TTL as the share key. The owner key is a
 * second per-process key, printed only in the terminal that started the server; it is never part of a review link nor
 * of `/api/share`. EP-005 replaces it with paired devices.
 */
export const OWNER_COOKIE = "frameback_owner";

export const ownerCookieName = (share: Pick<ShareConfig, "cookieId">) => `${OWNER_COOKIE}_${share.cookieId}`;
export const shareCookieName = (share: Pick<ShareConfig, "cookieId">) => `${SHARE_COOKIE}_${share.cookieId}`;

/** `--share` publishes on every private network; `--share tailscale` only on Tailscale. */
export type ShareMode = "lan" | "tailscale";

export const DEFAULT_SHARE_TTL_HOURS = 12;
export const MAX_SHARE_TTL_HOURS = 24;
/** failed key attempts per remote IP and window before answering 429 */
export const RATE_LIMIT_FAILURES = 20;
export const RATE_LIMIT_WINDOW_MS = 60_000;

/** Bind values that keep the main (unauthenticated) listener on this machine only. */
const LOOPBACK_BINDS = new Set(["127.0.0.1", "::1", "localhost"]);

/** True when FRAMEBACK_BIND is unset/empty or a loopback address. */
export function isLoopbackBind(bind: string | undefined): boolean {
  const v = (bind ?? "").trim().toLowerCase();
  return v === "" || LOOPBACK_BINDS.has(v);
}

/**
 * `--share` opens its own key-gated listeners on private addresses; a non-loopback FRAMEBACK_BIND would expose the
 * unauthenticated main listener next to them. Returns the error to show, or undefined when the combination is safe.
 */
export function shareBindConflict(bind: string | undefined): string | undefined {
  if (isLoopbackBind(bind)) return undefined;
  return (
    `--share cannot be used with FRAMEBACK_BIND=${bind!.trim()}. --share opens its own listeners that require the key, ` +
    `but FRAMEBACK_BIND makes the main listener (no authentication) reachable from other machines. ` +
    `Unset FRAMEBACK_BIND to use --share, or do not use --share inside the container (publish its port on 127.0.0.1 instead).`
  );
}

export interface ShareConfig {
  /**
   * primary reviewer key: random per process; 192 bits, base64url. It is the reviewer key of the FIRST review registered
   * on this server (for `open --share`, the video it was started with) and unlocks only that review (M1, see
   * `ReviewerGrants`). Other reviews get their own key the first time a link is issued for them.
   */
  key: string;
  /** reviewer keys scoped to review ids (M1); built by `createApp` from `key` when absent */
  grants?: ReviewerGrants;
  /**
   * owner key (EP-006 §9): random per process, distinct from `key`, same TTL. Printed only in the terminal; never in a
   * review link or `/api/share`. Absent => there is no owner principal (only reviewer and the trusted local client).
   */
  ownerKey?: string;
  /** random per process, public: suffix of this server's cookie names so servers on one host do not collide */
  cookieId: string;
  /** lowercase hostnames / IPs (no port) this machine answers to, besides loopback */
  hosts: string[];
  /** local addresses (IPv4, no `::ffff:`) a request may arrive on; anything else is refused */
  listen: Set<string>;
  /** epoch ms after which the key stops working for remote peers */
  expiresAt: number;
  mode: ShareMode;
}

export interface ShareLink {
  url: string;
  kind: "tailscale" | "lan";
}

export function newShareKey(): string {
  return randomBytes(24).toString("base64url");
}

/** Reviewer key and owner key for one process: both random, never equal. */
export function newShareKeys(): { key: string; ownerKey: string; cookieId: string } {
  const key = newShareKey();
  let ownerKey = newShareKey();
  while (ownerKey === key) ownerKey = newShareKey();
  return { key, ownerKey, cookieId: randomBytes(6).toString("base64url") };
}

/**
 * Reviewer keys scoped to reviews (M1). A server holds many reviews (`serve --root`, several `open` attaching to one
 * server), so a reviewer key must unlock only the review(s) it was issued for:
 * - the primary key (`ShareConfig.key`) belongs to the first review registered on the server;
 * - every other review gets its own key the first time a link is issued for it (`keyFor`: `open --share` through
 *   `/api/share?rid=` or `RunningServer.share.links(rid)`); asking again returns the same key;
 * - following the next version the agent delivered (`/media/:rid/next`) adds that review to the scope of the keys that
 *   reached it (`extend`), so a reviewer keeps walking their own chain and nothing else.
 * Each grant has its own cookie (`<shareCookieName>` for the primary, `<shareCookieName>.<id>` for the others), so one
 * browser can hold links to several reviews of one server. The owner principal is not scoped.
 */
export interface ReviewerGrant {
  /** public, random; suffix of the grant's cookie name ("" = the primary key) */
  id: string;
  key: string;
  /** the review this key was issued for (undefined for the primary: the first review registered) */
  issuedFor?: string;
  /** reviews added by following the chain */
  extra: Set<string>;
}

export class ReviewerGrants {
  private readonly list: ReviewerGrant[];
  constructor(primaryKey: string, private readonly firstRid: () => string | undefined, private readonly reserved: string[] = []) {
    this.list = [{ id: "", key: primaryKey, extra: new Set() }];
  }

  get primary(): ReviewerGrant {
    return this.list[0];
  }

  /** Review ids a grant unlocks. */
  scope(g: ReviewerGrant): Set<string> {
    const out = new Set(g.extra);
    const own = g.id === "" ? this.firstRid() : g.issuedFor;
    if (own !== undefined) out.add(own);
    return out;
  }

  /** The reviewer key to put in a link for `rid` (minted on first use, then stable). */
  keyFor(rid: string): string {
    if (this.firstRid() === rid) return this.primary.key;
    const known = this.list.find((g) => g.issuedFor === rid);
    if (known) return known.key;
    let key = newShareKey();
    while (this.reserved.includes(key) || this.list.some((g) => g.key === key)) key = newShareKey();
    let id = randomBytes(6).toString("base64url");
    while (this.list.some((g) => g.id === id)) id = randomBytes(6).toString("base64url");
    this.list.push({ id, key, issuedFor: rid, extra: new Set() });
    return key;
  }

  /** The grant whose key is `given` (constant-time per grant; every grant is compared). */
  byKey(given: unknown): ReviewerGrant | undefined {
    let hit: ReviewerGrant | undefined;
    for (const g of this.list) if (keyMatches(g.key, given) && !hit) hit = g;
    return hit;
  }

  byId(id: string): ReviewerGrant | undefined {
    return this.list.find((g) => g.id === id);
  }

  /** `to` joins the scope of each of `grants` that already unlocks `from`. */
  extend(grants: ReviewerGrant[], from: string, to: string): void {
    for (const g of grants) if (this.scope(g).has(from)) g.extra.add(to);
  }
}

/** Cookie name of one reviewer grant: the primary keeps the plain per-server name (BL-084). */
export const grantCookieName = (share: Pick<ShareConfig, "cookieId">, g: Pick<ReviewerGrant, "id">) =>
  g.id === "" ? shareCookieName(share) : `${shareCookieName(share)}.${g.id}`;

/** Every `name=value` of a Cookie header (first wins per name). */
export function cookiePairs(header: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const name = part.slice(0, i).trim();
    if (!out.has(name)) out.set(name, part.slice(i + 1).trim());
  }
  return out;
}

/** The reviewer grants whose cookie this request carries with the right key. Unknown or wrong ones are ignored. */
export function grantsFromCookies(share: ShareConfig & { grants: ReviewerGrants }, header: string | undefined): ReviewerGrant[] {
  const base = shareCookieName(share);
  const out: ReviewerGrant[] = [];
  for (const [name, value] of cookiePairs(header)) {
    let id: string;
    if (name === base) id = "";
    else if (name.startsWith(`${base}.`) && name.length > base.length + 1) id = name.slice(base.length + 1);
    else continue;
    const g = share.grants.byId(id);
    if (g && keyMatches(g.key, value)) out.push(g);
  }
  return out;
}

const digest = (v: string) => createHash("sha256").update(v, "utf8").digest();

/**
 * Constant-time key check. Both sides are hashed first, so neither the content nor the length of the expected key
 * leaks through timing. An empty expected key never matches.
 */
export function keyMatches(expected: string | undefined, given: unknown): boolean {
  if (typeof expected !== "string" || expected.length === 0) return false;
  if (typeof given !== "string" || given.length === 0 || given.length > 1024) return false;
  return timingSafeEqual(digest(expected), digest(given));
}

/**
 * Same-origin path to send the browser to after a key was accepted (the key itself removed). Never protocol-relative:
 * a path normalised to `//host` would otherwise be an open redirect.
 */
export function redirectPathWithoutKey(originalUrl: string): string {
  const url = new URL(originalUrl, "http://x");
  url.searchParams.delete("key");
  return url.pathname.replace(/^\/+/, "/") + url.search;
}

export function cookieValue(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

/** `::ffff:10.0.0.2` -> `10.0.0.2` */
export function plainAddress(addr: string | undefined): string {
  return (addr ?? "").replace(/^::ffff:/i, "");
}

export function isLoopbackAddress(addr: string | undefined): boolean {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

/** Hostname of a `Host` header value (port and IPv6 brackets handled), lowercased. */
export function hostnameOf(host: string): string {
  const h = host.toLowerCase();
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
  return h.replace(/:\d+$/, "");
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * A request that may skip the key: loopback socket AND loopback `Host` AND no proxy headers.
 * A local reverse proxy (`tailscale serve`, nginx…) also connects from loopback, but forwards a foreign Host
 * or adds forwarding headers: those requests are treated as remote.
 */
export function isTrustedLocal(req: IncomingMessage): boolean {
  if (!isLoopbackAddress(req.socket.remoteAddress)) return false;
  if (!LOOPBACK_HOSTNAMES.has(hostnameOf(req.headers.host ?? ""))) return false;
  const h = req.headers;
  return h["x-forwarded-for"] === undefined && h.forwarded === undefined && h["x-forwarded-host"] === undefined && h["x-real-ip"] === undefined;
}

function ipv4(ip: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

/** 100.64.0.0/10 (carrier-grade NAT; Tailscale addresses live here) */
export function isTailscaleRange(ip: string): boolean {
  const a = ipv4(ip);
  return !!a && a[0] === 100 && a[1] >= 64 && a[1] <= 127;
}

/** RFC 1918 (10/8, 172.16/12, 192.168/16) or 100.64/10. Public addresses are never listened on. */
export function isPrivateAddress(ip: string): boolean {
  const a = ipv4(ip);
  if (!a) return false;
  return a[0] === 10 || (a[0] === 172 && a[1] >= 16 && a[1] <= 31) || (a[0] === 192 && a[1] === 168) || isTailscaleRange(ip);
}

/** Private IPv4 addresses of this machine's interfaces (no loopback, no link-local, no public). */
export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list ?? []) {
      if (i.family === "IPv4" && !i.internal && isPrivateAddress(i.address)) out.push(i.address);
    }
  }
  return out;
}

export interface TailscaleInfo {
  dnsName?: string;
  ips: string[];
}

const TAILSCALE_BINS = [
  "tailscale",
  "/usr/local/bin/tailscale",
  "/opt/homebrew/bin/tailscale",
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
];

function run(bin: string): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      execFile(bin, ["status", "--json"], { timeout: 1500, maxBuffer: 4 * 1024 * 1024, env: childEnv() }, (err, stdout) => resolve(err ? null : stdout));
    } catch {
      resolve(null);
    }
  });
}

type Interfaces = ReturnType<typeof os.networkInterfaces>;

/** Tunnel interface a Tailscale address can live on: `utunN` (macOS), `tailscale0` (Linux). */
function isTunnelInterface(name: string): boolean {
  return /^utun\d+$/.test(name) || /^tailscale\d+$/.test(name);
}

/**
 * Fallback when no CLI answers (e.g. under launchd, where the app's CLI refuses to start): Tailscale IPv4 addresses
 * (100.64.0.0/10) on a tunnel interface. The same range on en0/eth0 (carrier-grade NAT ISPs) is NOT Tailscale and is
 * ignored, so the service never publishes there. No MagicDNS name is known on this path.
 */
export function tailscaleFromInterfaces(interfaces: Interfaces = os.networkInterfaces()): TailscaleInfo | null {
  const ips: string[] = [];
  for (const [name, list] of Object.entries(interfaces)) {
    if (!isTunnelInterface(name)) continue;
    for (const i of list ?? []) {
      if (i.family === "IPv4" && !i.internal && isTailscaleRange(i.address)) ips.push(i.address);
    }
  }
  return ips.length ? { ips: [...new Set(ips)] } : null;
}

/** Optional: never throws, returns null when Tailscale is absent, stopped or slow. */
export async function detectTailscale(
  runner: (bin: string) => Promise<string | null> = run,
  interfaces: () => Interfaces = os.networkInterfaces,
  bins: string[] = TAILSCALE_BINS,
): Promise<TailscaleInfo | null> {
  for (const bin of bins) {
    const out = await runner(bin);
    if (!out) continue;
    try {
      const status = JSON.parse(out) as { BackendState?: string; Self?: { DNSName?: string; TailscaleIPs?: string[] } };
      const self = status.Self;
      if (!self || (status.BackendState && status.BackendState !== "Running")) {
        // The CLI answered that Tailscale is not running: believe it, do not guess from interfaces.
        if (self || status.BackendState) return null;
        continue;
      }
      const dnsName = self.DNSName?.replace(/\.$/, "").toLowerCase() || undefined;
      const ips = (self.TailscaleIPs ?? []).filter(isTailscaleRange);
      if (ips.length) return { dnsName, ips };
    } catch {
      /* not JSON (e.g. the app CLI under launchd): try the next binary */
    }
  }
  try {
    return tailscaleFromInterfaces(interfaces());
  } catch {
    return null;
  }
}

export interface ShareNetwork {
  /** links to print, Tailscale first */
  links: { host: string; kind: ShareLink["kind"] }[];
  /** everything the Host guard should accept */
  accepted: string[];
  /** addresses to listen on besides 127.0.0.1 */
  listen: string[];
}

export class NoTailscaleError extends Error {
  constructor() {
    super("--share tailscale: Tailscale is not running on this computer (start it and sign in, or use --share for your local network)");
  }
}

/** Pure: build what to print, accept and listen on from what was detected. */
export function planNetwork(mode: ShareMode, hostname: string, lan: string[], ts: TailscaleInfo | null): ShareNetwork {
  const name = hostname.toLowerCase().replace(/\.local$/, "");
  const tsHosts = ts ? [...(ts.dnsName ? [ts.dnsName] : []), ...ts.ips] : [];
  const lanOnly = lan.filter((ip) => !ts?.ips.includes(ip));
  const links: ShareNetwork["links"] = tsHosts.map((host) => ({ host, kind: "tailscale" as const }));
  let accepted = [...tsHosts];
  let listen = [...(ts?.ips ?? [])];
  if (mode === "lan") {
    links.push(...[`${name}.local`, ...lanOnly].map((host) => ({ host, kind: "lan" as const })));
    accepted = [...accepted, `${name}.local`, name, hostname.toLowerCase(), ...lanOnly];
    listen = [...listen, ...lanOnly];
  }
  const seen = new Set<string>();
  return {
    links: links.filter((l) => !seen.has(l.host) && seen.add(l.host)),
    accepted: [...new Set(accepted)],
    listen: [...new Set(listen)].filter(isPrivateAddress),
  };
}

export async function detectNetwork(mode: ShareMode, detect: () => Promise<TailscaleInfo | null> = detectTailscale): Promise<ShareNetwork> {
  const ts = await detect();
  if (mode === "tailscale" && !ts) throw new NoTailscaleError();
  return planNetwork(mode, os.hostname(), lanAddresses(), ts);
}

export function shareLinks(links: ShareNetwork["links"], port: number, key: string, rid?: string): ShareLink[] {
  const q = `${rid ? `r=${encodeURIComponent(rid)}&` : ""}key=${encodeURIComponent(key)}`;
  return links.map(({ host, kind }) => ({ url: `http://${host}:${port}/?${q}`, kind }));
}

export function parseShareTtl(value: string): number {
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_SHARE_TTL_HOURS) {
    throw new Error(`--share-ttl must be a number of hours above 0 and at most ${MAX_SHARE_TTL_HOURS} (got '${value}')`);
  }
  return hours;
}

export function shareWarning(ttlHours: number, reviewerLink = true, kind: "review" | "root" = "review"): string[] {
  const ttl = ttlHours >= 1 ? `${+ttlHours.toFixed(2)} h` : ttlHours * 60 >= 1 ? `${Math.round(ttlHours * 60)} min` : `${Math.max(1, Math.round(ttlHours * 3600))} s`;
  const out = [
    "frameback: SHARE MODE — YOUR link (printed above, only in this terminal) is for your own devices: it sees the projects of the root and their files, and (when available) uploads to raw/ and approves finals. Do not send it to anyone.",
  ];
  if (reviewerLink) {
    out.push(
      "frameback: the optional REVIEWER link is only for someone else: whoever has it can watch the video, comment and submit the review (nothing else).",
      "frameback: they also see the script sidecar, if any (text, decisions, directions, earlier versions) and can accept the agent's script proposals.",
    );
  } else if (kind === "review") {
    out.push("frameback: the reviewer link is hidden (--no-reviewer-link); it was not printed anywhere.");
  }
  out.push(`frameback: ${kind === "root" || !reviewerLink ? "your link expires" : "both links expire"} in ${ttl} or when this process exits (Ctrl+C); a new run makes new links.`);
  return out;
}

/**
 * BL-054 (review I4): `--share` (local network) listens on every private address of this machine, and that includes
 * VM, container and VPN bridges, not only the wifi. Say so with the addresses, and point at `--share tailscale`. Empty
 * for `--share tailscale` or when no LAN address is listened on.
 */
export function exposureWarning(mode: ShareMode, listening: readonly string[]): string[] {
  if (mode !== "lan") return [];
  const lan = listening.filter((a) => isPrivateAddress(a) && !isTailscaleRange(a));
  if (lan.length === 0) return [];
  const n = lan.length === 1 ? "1 local network address" : `${lan.length} local network addresses`;
  return [
    `frameback: --share (local network) listens on ${n}: ${lan.join(", ")}. Every device on those networks can reach this port (wifi, and also virtual machine, container or VPN bridges of this computer); the key is still required. Prefer --share tailscale: it listens only on Tailscale.`,
  ];
}

/** Pairing links (BL-065): same hosts as the other links, `/pair?code=`. Terminal (stderr) only, like owner links. */
export function pairingLinks(links: ShareNetwork["links"], port: number, code: string): ShareLink[] {
  return links.map(({ host, kind }) => ({ url: `http://${host}:${port}/pair?code=${encodeURIComponent(code)}`, kind }));
}

/** Owner links: same hosts as the review links, with the owner key. Print them only in the terminal. */
export function ownerLinks(links: ShareNetwork["links"], port: number, ownerKey: string, rid?: string): ShareLink[] {
  return shareLinks(links, port, ownerKey, rid);
}

// ----------------------------------------------------------- remote allowlist --

const RID = "[^/]+";
const CID = "c-\\d{4,}";
const ALLOWED: [methods: string[], path: RegExp][] = [
  [["GET"], new RegExp(`^/api/reviews/?$`)],
  [["GET"], new RegExp(`^/api/reviews/${RID}/?$`)],
  [["GET"], new RegExp(`^/api/reviews/${RID}/(video-status|timeline|waveform|events|comments|script-versions|presence)/?$`)],
  [["GET"], new RegExp(`^/api/reviews/${RID}/script-versions/[^/]+/?$`)],
  // BL-118: the filmstrip of the delivered cut, and nothing of the source recordings: the lanes view (for a reviewer it
  // lists no speaker, multicam.ts) and the thumbnail strips of the cut itself. A speaker's waveform, files and strips are
  // the owner's (capabilities.ts).
  [["GET"], new RegExp(`^/api/reviews/${RID}/multicam/?$`)],
  [["GET"], new RegExp(`^/media/${RID}/thumbs/video/\\d{1,3}/\\d{1,6}$`)],
  [["GET", "PATCH", "DELETE"], new RegExp(`^/api/reviews/${RID}/comments/${CID}/?$`)],
  [["POST"], new RegExp(`^/api/reviews/${RID}/comments/?$`)],
  [["POST"], new RegExp(`^/api/reviews/${RID}/comments/${CID}/(status|thread|accept-proposal)/?$`)],
  [["PUT"], new RegExp(`^/api/reviews/${RID}/comments/${CID}/snapshot/?$`)],
  [["POST"], new RegExp(`^/api/reviews/${RID}/(submit|reopen)/?$`)],
  // `next` registers review.nextVideo, a path written by the local agent in review.json, never one sent by the peer; for
  // the reviewer only a stored, existing nextVideo (no name-based search, L1) and only from a review in their scope (M1)
  [["GET"], new RegExp(`^/media/${RID}/(video|next)/?$`)],
  [["GET"], new RegExp(`^/media/${RID}/snapshots/[^/]+$`)],
  // BL-089: files the agent attached to a thread message of a review in the reviewer's scope (addressed by position)
  [["GET"], new RegExp(`^/media/${RID}/attachments/${CID}/\\d{1,4}/\\d{1,3}$`)],
  // BL-125: the waveform of an attached audio file, same address
  [["GET"], new RegExp(`^/api/reviews/${RID}/comments/${CID}/attachments/\\d{1,4}/\\d{1,3}/waveform$`)],
  // EP-004 (BL-058): choosing a variant is a reviewer action; the variants / post text of a review in the scope
  [["POST"], new RegExp(`^/api/reviews/${RID}/choice/?$`)],
  [["GET"], new RegExp(`^/media/${RID}/asset/([a-z]|post)$`)],
];

/**
 * What a peer with the key may call. Everything else (registering videos, `/api/share`, `video-info`, health…) is 403.
 * Which reviews (`RID`) a reviewer key reaches is decided by `ReviewerGrants` in the app (M1): another review is 404.
 */
export function remoteAllowed(method: string, path: string): boolean {
  const m = method === "HEAD" ? "GET" : method;
  // Express routes case-insensitively: `/API/health` reaches the `/api/health` handler. Classify the prefix the same
  // way, so such a path is checked against the (case-sensitive) allowlist and denied, instead of passing as a UI GET.
  const lower = path.toLowerCase();
  if (lower === "/api" || lower.startsWith("/api/") || lower === "/media" || lower.startsWith("/media/")) {
    return ALLOWED.some(([methods, re]) => methods.includes(m) && re.test(path));
  }
  // BL-167: the live trial page is the owner's, like the routes it calls (capabilities.ts)
  if (lower === "/live" || lower.startsWith("/live/")) return false;
  return m === "GET"; // the web UI: static assets and index.html
}

// --------------------------------------------------------------- rate limit --

/** Failed key attempts per remote address, fixed window, in memory. */
export class FailureLimiter {
  private hits = new Map<string, { count: number; resetAt: number }>();
  constructor(private max = RATE_LIMIT_FAILURES, private windowMs = RATE_LIMIT_WINDOW_MS, private now = () => Date.now()) {}

  blocked(ip: string): boolean {
    const h = this.hits.get(ip);
    if (!h) return false;
    if (h.resetAt <= this.now()) {
      this.hits.delete(ip);
      return false;
    }
    return h.count >= this.max;
  }

  fail(ip: string): void {
    const t = this.now();
    if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.resetAt <= t) this.hits.delete(k);
    const h = this.hits.get(ip);
    if (!h || h.resetAt <= t) this.hits.set(ip, { count: 1, resetAt: t + this.windowMs });
    else h.count++;
  }
}

// ------------------------------------------------------------------- pages --

const page = (body: string) =>
  "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\"><title>Frameback</title>" +
  `<body style="font:16px system-ui;max-width:36rem;margin:4rem auto;padding:0 1rem"><h1>Frameback</h1>${body}`;

export const UNAUTHORIZED_PAGE = page(
  "<p>This review is private. Ask whoever sent it for the full link (it ends in <code>?key=…</code>) and open that link here.</p>",
);
export const EXPIRED_PAGE = page("<p>This review link has expired. Ask whoever sent it for a new link.</p>");

const escapeHtml = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * Answer to a valid owner `?key=`: 200 + same-origin meta refresh instead of a 302. The owner cookie is SameSite=Strict,
 * and browsers do not send a Strict cookie on a redirect chain that started on another site (a link tapped in a chat or
 * mail app), so a 302 would loop into 401. A refresh started by this page is a same-site navigation.
 */
export function ownerLandingPage(target: string): string {
  const t = escapeHtml(target);
  return (
    "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\">" +
    `<meta http-equiv="refresh" content="0;url=${t}"><title>Frameback</title>` +
    `<body style="font:16px system-ui;max-width:36rem;margin:4rem auto;padding:0 1rem"><h1>Frameback</h1>` +
    `<p>Signed in as the owner on this device. <a href="${t}">Continue</a></p>`
  );
}
export const DEVICE_REMOVED_PAGE = page(
  "<p>This device was removed or its access expired; pair again. On your Mac run <code>frameback devices pair</code> and open the new link here.</p>",
);
export const PAIRING_INVALID_PAGE = page(
  "<p>This pairing link was already used or has expired (links work once, for 10 minutes). On your Mac run <code>frameback devices pair</code> and open the new link here.</p>",
);
export const TOO_MANY_DEVICES_PAGE = page(
  "<p>There are already 20 paired devices. On your Mac remove one (<code>frameback devices list</code>, then <code>frameback devices revoke &lt;id&gt;</code>) and open this link again.</p>",
);

/** Answer to a redeemed pairing link: same-origin refresh (the device cookie is SameSite=Strict, see ownerLandingPage). */
export function deviceLandingPage(name: string, days: number): string {
  return (
    "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\">" +
    `<meta http-equiv="refresh" content="2;url=/"><title>Frameback</title>` +
    `<body style="font:16px system-ui;max-width:36rem;margin:4rem auto;padding:0 1rem"><h1>Frameback</h1>` +
    `<p>This device (${escapeHtml(name)}) is paired: it opens Frameback as the owner for ${+days.toFixed(2)} days, also after the server restarts, on every Frameback server of that Mac. Use this same address from now on. <a href="/">Continue</a></p>`
  );
}
export const TOO_MANY_PAGE = page("<p>Too many attempts with a wrong link. Wait a minute and open the full link again.</p>");
