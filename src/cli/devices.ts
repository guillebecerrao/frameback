/**
 * `frameback devices pair | list | revoke` (BL-065): the owner's paired devices, stored in the user's global registry
 * (`$FRAMEBACK_HOME/devices.json`, see src/server/devices.ts). The CLI runs on this Mac and edits this user's file, so
 * it is local only by construction; no server route can create a pairing.
 *
 * The pairing link is a credential (like the owner link): it is printed on stderr only, never on stdout.
 */
import { DEFAULT_PORT } from "../core/index.js";
import { DeviceStore, PAIRING_TTL_MS, type DeviceInfo } from "../server/devices.js";
import { detectNetwork, NoTailscaleError, pairingLinks, type ShareMode, type ShareNetwork } from "../server/share.js";
import { pickRecommended } from "./open.js";

const HOST = "127.0.0.1";
const PORT_SPAN = 10;

export interface PairOptions {
  name?: string;
  days: number;
  /** port of the Frameback server the link points at; default: the first running shared server from 4747, else 4747 */
  port?: number;
  network?: ShareMode;
}

export interface PairDeps {
  store: DeviceStore;
  /** tests inject the plan; default: detect Tailscale, else the local network */
  detect?: (mode: ShareMode) => Promise<ShareNetwork>;
  /** tests inject; default probes 127.0.0.1 */
  findPort?: () => Promise<number | undefined>;
  err?: (line: string) => void;
  out?: (line: string) => void;
}

/** First local Frameback server in 4747..4757 started with --share (it is the one reachable from the phone). */
export async function findSharedServer(from = DEFAULT_PORT): Promise<number | undefined> {
  for (let port = from; port <= from + PORT_SPAN; port++) {
    try {
      const r = await fetch(`http://${HOST}:${port}/api/health`, { signal: AbortSignal.timeout(600) });
      const h = (await r.json()) as { app?: string; share?: boolean };
      if (h.app === "frameback" && h.share) return port;
    } catch {
      /* nothing there */
    }
  }
  return undefined;
}

async function plan(o: PairOptions, detect: (mode: ShareMode) => Promise<ShareNetwork>): Promise<ShareNetwork> {
  if (o.network) return detect(o.network);
  try {
    return await detect("tailscale");
  } catch (e) {
    if (e instanceof NoTailscaleError) return detect("lan");
    throw e;
  }
}

export async function pairCommand(o: PairOptions, deps: PairDeps): Promise<void> {
  const err = deps.err ?? ((l: string) => console.error(l));
  const out = deps.out ?? ((l: string) => console.log(l));
  const net = await plan(o, deps.detect ?? detectNetwork);
  if (net.links.length === 0) throw new Error("no private network found (start Tailscale, or connect to a wifi) — the device needs an address of this Mac to open");
  let port = o.port;
  let note: string | undefined;
  if (port === undefined) {
    port = await (deps.findPort ?? findSharedServer)();
    if (port === undefined) {
      port = DEFAULT_PORT;
      note = `No Frameback server with --share is running on ${DEFAULT_PORT}–${DEFAULT_PORT + PORT_SPAN}. Start one before opening the link, e.g.: frameback serve --root <dir> --share tailscale --port ${DEFAULT_PORT}`;
    }
  }
  const { code, ttlDays } = await deps.store.createPairing({ name: o.name, ttlDays: o.days });
  const links = pairingLinks(net.links, port, code);
  const main = pickRecommended(links);
  const others = links.filter((l) => l !== main);
  const minutes = Math.round(PAIRING_TTL_MS / 60_000);
  err("");
  err(`PAIRING link — open it ONCE on the device you want to pair (works one time, for ${minutes} minutes; keep it to yourself):`);
  err(`  ${main.url}`);
  if (others.length) {
    err("Other addresses for the same pairing link (only if the one above does not open):");
    for (const l of others) err(`  ${l.url}`);
  }
  err("");
  err(`The device then opens Frameback as YOU for ${ttlDays} days, on every Frameback server of this Mac (any port), also after restarts.`);
  err("Afterwards, always open Frameback on that device with the same address (save it to the home screen); the device cookie belongs to that address.");
  if (note) err(note);
  err("");
  // stdout carries no secret: tools that capture it never see the link
  out(`frameback: pairing link printed on stderr (valid ${minutes} min, single use). List devices: frameback devices list`);
}

function fmtDate(iso: string | null): string {
  return iso ? iso.replace("T", " ").replace(/:\d\d(\.\d+)?Z$/, "Z") : "—";
}

export function formatDevices(list: DeviceInfo[]): string[] {
  if (list.length === 0) return ["No paired devices. Pair one with: frameback devices pair"];
  const out = [`${list.length} paired device(s):`];
  for (const d of list) out.push(`  ${d.id}  ${d.name.padEnd(12)}  paired ${fmtDate(d.created)}  last seen ${fmtDate(d.lastSeen)}  expires ${fmtDate(d.expires)}`);
  return out;
}

/** One stderr line for `serve/open --share`: paired devices do not need the per-run link. Never throws. */
export async function devicesNotice(store: DeviceStore = new DeviceStore()): Promise<string> {
  const n = await store.list().then((l) => l.length).catch(() => 0);
  return n > 0
    ? `frameback: ${n} paired device(s) open this server as you without any link, also after the link above expires (frameback devices list).`
    : "frameback: tired of a new link on every restart? Pair your phone or other computer once: frameback devices pair";
}
