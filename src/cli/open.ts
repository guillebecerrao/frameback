/** `frameback open` — start the review server for a video, or attach to one that is already running. */
import { checkWebhookConfig } from "../core/webhook.js";
import path from "node:path";
import { openBrowser } from "./browser.js";
import { devicesNotice } from "./devices.js";
import { describeAsset, readReview, reviewableAssetName, terminalSafe, type Health, type RegisterReviewRequest, type RegisterReviewResponse } from "../core/index.js";
import { promises as fsp } from "node:fs";
import { DEV_UI_PORT } from "../server/app.js";
import { assertVideoFile, startServer } from "../server/index.js";
import { systemDisks } from "../server/disks.js";
import { exposureWarning, shareBindConflict, shareWarning, DEFAULT_SHARE_TTL_HOURS, type ShareLink, type ShareMode } from "../server/share.js";

export interface OpenCommandOptions {
  port: number;
  open: boolean;
  edl?: string;
  timeline?: string;
  /** explicit script sidecar; re-freezes an existing review's script */
  script?: string;
  /** commander turns `--no-script` into script === false */
  noScript?: boolean;
  carry: boolean;
  force?: boolean;
  dev?: boolean;
  /** let another computer review with a key in the link: all private networks, or Tailscale only */
  share?: ShareMode;
  /** print the optional reviewer link (default true); false hides it: only the owner link is shown */
  reviewerLink?: boolean;
  /** hours the share key stays valid */
  shareTtl?: number;
  webhook?: string;
  /** largest accepted upload to a project's raw/, in GB (default 8, max 50) */
  maxUploadGb?: number;
}

/** How many consecutive ports to try after the requested one. */
const PORT_SPAN = 10;
/** Retries on one port when another `frameback open` wins the race for it. */
const BIND_RETRIES = 4;
const HOST = "127.0.0.1";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Probe = "frameback" | "other" | "none";

async function probePort(port: number): Promise<Probe> {
  try {
    const res = await fetch(`http://${HOST}:${port}/api/health`, { signal: AbortSignal.timeout(800) });
    const health = (await res.json().catch(() => null)) as Partial<Health> | null;
    return health?.app === "frameback" ? "frameback" : "other";
  } catch {
    return "none";
  }
}

async function registerRemote(port: number, req: RegisterReviewRequest): Promise<RegisterReviewResponse> {
  const res = await fetch(`http://${HOST}:${port}/api/reviews`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(req),
  });
  const body = (await res.json().catch(() => null)) as (RegisterReviewResponse & { error?: string }) | null;
  if (!res.ok || !body) throw new Error(body?.error ?? `server on port ${port} answered ${res.status}`);
  return body;
}

interface RemoteShare {
  links: ShareLink[];
  mode: ShareMode;
  expiresAt: string;
}

/** Ask a running `--share` server (trusted local clients only) for the links to give the other computer. */
async function remoteShare(port: number, rid: string): Promise<RemoteShare> {
  const res = await fetch(`http://${HOST}:${port}/api/share?rid=${encodeURIComponent(rid)}`, { signal: AbortSignal.timeout(2000) });
  const body = (await res.json().catch(() => null)) as Partial<RemoteShare> | null;
  if (!res.ok || !body?.links || !body.mode || !body.expiresAt) throw new Error(`server on port ${port} did not return share links (${res.status})`);
  return body as RemoteShare;
}

const LABEL: Record<ShareLink["kind"], string> = {
  tailscale: "Tailscale · encrypted",
  lan: "local network · trusted networks only (home/office)",
};

const IP_HOST = /^http:\/\/\d{1,3}(\.\d{1,3}){3}:/;

/** The one link to hand over: a Tailscale IP (no DNS needed), else a LAN IP, else whatever is first. */
export function pickRecommended(links: ShareLink[]): ShareLink {
  const byIp = (kind: ShareLink["kind"]) => links.find((l) => l.kind === kind && IP_HOST.test(l.url));
  return byIp("tailscale") ?? byIp("lan") ?? links[0];
}

export function formatShare(links: ShareLink[]): string[] {
  if (links.length === 0) return ["No private network found to share on (connect to a wifi or start Tailscale, then run again)."];
  const main = pickRecommended(links);
  const others = links.filter((l) => l !== main);
  const out = [
    "",
    "Optional — REVIEWER link, only to share with SOMEONE ELSE (they can watch, comment and submit; you do not need it, use YOUR link above):",
    `  ${main.url}    [${LABEL[main.kind]}]`,
  ];
  if (others.length) {
    out.push("", "Other addresses for the same reviewer link (use them only if the one above does not open):");
    for (const l of others) out.push(`  ${l.url}    [${LABEL[l.kind]}]`);
  }
  return out;
}

function printShare(links: ShareLink[]): void {
  for (const line of formatShare(links)) console.log(line);
}

/**
 * The owner link (EP-006 §9, BL-081), for the terminal only: it goes to stderr, so tools and agents that pass the stdout
 * review link along never pick it up. It is never part of `/api/share`. It is THE link for the owner's own devices: this
 * Mac, another computer on the network, another computer far away over Tailscale.
 */
export function formatOwnerShare(links: ShareLink[]): string[] {
  if (links.length === 0) return [];
  const main = pickRecommended(links);
  const others = links.filter((l) => l !== main);
  const out = [
    "",
    "YOUR link — open it on your own devices (this Mac, another computer on your network, or far away over Tailscale). It sees the projects root and its files; keep it to yourself:",
    `  ${main.url}    [${LABEL[main.kind]}]`,
  ];
  if (others.length) {
    out.push("", "Other addresses for YOUR link (use them only if the one above does not open):");
    for (const l of others) out.push(`  ${l.url}    [${LABEL[l.kind]}]`);
  }
  out.push("");
  return out;
}

function printOwnerShare(links: ShareLink[]): void {
  for (const line of formatOwnerShare(links)) console.error(line);
}

function announce(port: number, rid: string, reviewDir: string, shared = false): void {
  console.log(`${shared ? "Frameback (this Mac only, no key)" : "Frameback"}: http://${HOST}:${port}/?r=${encodeURIComponent(rid)}`);
  console.log(terminalSafe(`Review dir: ${reviewDir}`));
}

/** EP-004: tell the agent what it opened (a cover set or a post text), the chain and how to follow it. Stderr only. */
async function reportAsset(reviewDir: string): Promise<void> {
  try {
    const review = await readReview(reviewDir);
    const asset = describeAsset(review);
    if (!asset) return;
    console.error(terminalSafe(`frameback: asset review: ${asset}${review.previous ? ` · previous ${review.previous}` : ""}`));
    const pick = review.subject?.kind === "image-set" ? "; choice.set = the reviewer's pick" : "";
    console.error(`frameback: follow it with \`frameback watch <review dir> --json\` (comments carry target, region and request${pick}); deliver the next round as the next vNN and open it again`);
  } catch {
    /* informational only */
  }
}

function report(carried: number | undefined, warnings: string[] | undefined): void {
  if (carried) console.error(`frameback: carried ${carried} comment(s) from the previous version for verification`);
  for (const warning of warnings ?? []) console.error(terminalSafe(`frameback: warning: ${warning}`)); // they quote project files
}

async function assertAssetFile(file: string): Promise<string> {
  const abs = path.resolve(file);
  if (!(await fsp.stat(abs).catch(() => null))?.isFile()) throw new Error(`asset not found: ${abs}`);
  return abs;
}

/**
 * BL-169: `frameback open <…_vNN.round>`. A live version is played by a server that was started for it (over a projects
 * folder, with `--live-trial`), so it only attaches: it never starts one.
 */
async function openLive(folder: string, opts: OpenCommandOptions): Promise<void> {
  const unused = Object.entries({ "--edl": opts.edl, "--timeline": opts.timeline, "--script": opts.script, "--no-script": opts.noScript, "--no-carry": !opts.carry, "--force": opts.force, "--share": opts.share, "--webhook": opts.webhook, "--dev": opts.dev })
    .filter(([, v]) => !!v).map(([flag]) => flag);
  if (unused.length) throw new Error(`${unused.join(", ")} cannot be used with a live version: it reads the sidecars beside its folder, and the running server decides how it is reached`);
  if (!(await fsp.stat(path.join(folder, "manifest.json")).catch(() => null))?.isFile()) throw new Error(`live version not found: ${folder} (a <name>_vNN.round folder with its manifest.json)`);

  let off: number | null = null;
  for (let port = opts.port; port <= opts.port + PORT_SPAN; port++) {
    if ((await probePort(port)) !== "frameback") continue;
    const res = await fetch(`http://${HOST}:${port}/api/reviews`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ video: folder }) });
    const body = (await res.json().catch(() => null)) as (RegisterReviewResponse & { error?: string; code?: string }) | null;
    if (res.ok && body) {
      announce(port, body.rid, body.reviewDir);
      report(body.carried, body.warnings);
      if (opts.open) await openBrowser(`http://${HOST}:${port}/?r=${encodeURIComponent(body.rid)}`);
      return;
    }
    if (body?.code === "live_off") off = port;
    else if (body?.code === "invalid_live_version") throw new Error(body.error);
    // otherwise: another folder's server (or an older one): look further
  }
  const how = "frameback serve --root <folder that holds the project> --live-trial";
  throw new Error(
    off !== null
      ? `the Frameback server on port ${off} covers this folder but does not play live versions. Start it with --live-trial (${how}), then run this again`
      : `no running Frameback server on ports ${opts.port}–${opts.port + PORT_SPAN} covers this live version. Start one (${how}), or name its port with --port`,
  );
}

export async function openCommand(videoArg: string, opts: OpenCommandOptions): Promise<void> {
  const folder = path.resolve(videoArg);
  if (folder.endsWith(".round")) return openLive(folder, opts);
  if (opts.share) {
    // refuse before touching the video or any port: see shareBindConflict
    const conflict = shareBindConflict(process.env.FRAMEBACK_BIND);
    if (conflict) throw new Error(conflict);
  }
  if (opts.webhook) process.env.FRAMEBACK_WEBHOOK_URL = opts.webhook;
  const webhookOrigin = checkWebhookConfig();
  // EP-004 (BL-058): a versioned cover/thumb image or post text opens the review of its artifact + version
  const video = reviewableAssetName(path.basename(videoArg)) ? await assertAssetFile(videoArg) : await assertVideoFile(videoArg);
  const request: RegisterReviewRequest = {
    video,
    edl: opts.edl ? path.resolve(opts.edl) : undefined,
    timeline: opts.timeline ? path.resolve(opts.timeline) : undefined,
    script: opts.script ? path.resolve(opts.script) : undefined,
    noScript: opts.noScript || undefined,
    carry: opts.carry,
    force: opts.force,
  };

  for (let port = opts.port; port <= opts.port + PORT_SPAN; port++) {
    for (let attempt = 0; attempt < BIND_RETRIES; attempt++) {
      const found = await probePort(port);
      if (found === "other") break; // not ours: next port
      if (found === "frameback") {
        if (opts.webhook) {
          console.error(
            `frameback: --webhook ignored: a Frameback server is already running on port ${port} and it is the one that writes the events. Set FRAMEBACK_WEBHOOK_URL when you start that server.`,
          );
        }
        const health = opts.share
          ? ((await (await fetch(`http://${HOST}:${port}/api/health`)).json().catch(() => null)) as Partial<Health> | null)
          : null;
        if (opts.share) {
          if (!health?.share) {
            throw new Error(
              `a Frameback server is already running on port ${port} without --share. Stop it (Ctrl+C in its terminal, or kill pid ${health?.pid ?? "?"}) and run this command again with --share`,
            );
          }
        }
        let shared: RemoteShare | undefined;
        if (opts.share) {
          shared = await remoteShare(port, "");
          if (shared.mode !== opts.share || Date.parse(shared.expiresAt) <= Date.now()) {
            throw new Error(
              `the Frameback server on port ${port} ${shared.mode !== opts.share ? `shares on ${shared.mode === "tailscale" ? "Tailscale only" : "all private networks"}` : "has an expired share link"}. Stop it (Ctrl+C in its terminal, or kill pid ${health?.pid ?? "?"}) and run this command again`,
            );
          }
        }
        const summary = await registerRemote(port, request);
        announce(port, summary.rid, summary.reviewDir, !!opts.share);
        report(summary.carried, summary.warnings);
        await reportAsset(summary.reviewDir);
        if (opts.share) {
          if (opts.reviewerLink !== false) printShare((await remoteShare(port, summary.rid)).links);
          console.error("frameback: YOUR (owner) link was printed by the terminal that started this server (it is never handed out by the server).");
        }
        if (opts.open) await openBrowser(`http://${HOST}:${port}/?r=${encodeURIComponent(summary.rid)}`);
        return;
      }

      let server;
      try {
        server = await startServer({ port, serveWeb: !opts.dev, dev: opts.dev, share: opts.share, shareTtlHours: opts.shareTtl, maxUploadGb: opts.maxUploadGb, space: { disks: systemDisks } });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EADDRINUSE") {
          // another `frameback open` may have just claimed this port: look at it again before moving on
          await sleep(150 + Math.random() * 150);
          continue;
        }
        throw e;
      }
      let result;
      try {
        result = await server.registry.register(video, { edlPath: request.edl, timelinePath: request.timeline, scriptPath: request.script, noScript: request.noScript, carry: opts.carry, force: opts.force });
      } catch (e) {
        await server.close(); // never leave an empty server (and a taken port) behind
        throw e;
      }
      const { entry, prepared } = result;
      if (webhookOrigin) console.error(`frameback: webhook push enabled -> ${webhookOrigin} (opt-in; human events only)`);
      announce(server.port, entry.rid, entry.reviewDir, !!opts.share);
      report(prepared.carried, prepared.warnings);
      await reportAsset(entry.reviewDir);
      if (opts.dev) {
        console.error("frameback: dev mode — the API is served here, the UI comes from the Vite dev server");
        console.error(`frameback: dev mode accepts cross-origin requests from the Vite dev server (port ${DEV_UI_PORT}) only`);
      }
      if (server.share) {
        printOwnerShare(server.share.ownerLinks(entry.rid));
        if (opts.reviewerLink !== false) printShare(server.share.links(entry.rid));
        for (const line of shareWarning(opts.shareTtl ?? DEFAULT_SHARE_TTL_HOURS, opts.reviewerLink !== false)) console.error(line);
        for (const line of exposureWarning(server.share.mode, server.share.listening)) console.error(line);
        console.error(await devicesNotice());
      }
      if (opts.open) await openBrowser(`${server.url}/?r=${encodeURIComponent(entry.rid)}`);

      const shutdown = () => void server.close().then(() => process.exit(0));
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      return; // the listening server keeps the process alive
    }
  }
  throw new Error(`no free port in ${opts.port}–${opts.port + PORT_SPAN} (use --port)`);
}
