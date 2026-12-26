/** Frameback HTTP server: lifecycle, registry and web UI location. */
import { existsSync, promises as fs } from "node:fs";
import { addChainCeiling } from "../core/chain.js";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, type AppOptions } from "./app.js";
import { Registry } from "./registry.js";
import { DeviceStore, framebackHome } from "./devices.js";
import { ConnectionStore } from "./publish/connections.js";
import { FAKE_PROVIDER_ENV, builtinProviders } from "./publish/provider.js";
import type { PublisherOptions } from "./publish/publisher.js";
import { GIB, parseMaxUploadGb } from "./uploads.js";
import {
  DEFAULT_SHARE_TTL_HOURS,
  MAX_SHARE_TTL_HOURS,
  detectNetwork,
  isLoopbackBind,
  newShareKeys,
  ownerLinks,
  ReviewerGrants,
  shareBindConflict,
  shareLinks,
  type ShareConfig,
  type ShareLink,
  type ShareMode,
  type ShareNetwork,
} from "./share.js";

export { Registry } from "./registry.js";
export { ProjectIndex } from "./projects.js";
export type { RegistryEntry } from "./registry.js";
export { assertVideoFile, prepareReview, splitVersion, InvalidVideoError, VideoChangedError } from "./prepare.js";

export interface StartServerOptions {
  /** 0 = ephemeral */
  port?: number;
  /** serve the built web UI (disable when the Vite dev server fronts this one) */
  serveWeb?: boolean;
  dev?: boolean;
  /** tests: the Trash and the disks (freeing and archiving a project) */
  space?: AppOptions["space"];
  /** also listen on private networks; untrusted peers need the key (see share.ts). `true` = "lan" */
  share?: boolean | ShareMode;
  /** hours the share key stays valid (default 12, max 24) */
  shareTtlHours?: number;
  /** tests: use this network plan instead of detecting interfaces and Tailscale */
  shareNetwork?: ShareNetwork;
  /** projects root (EP-006); default: FRAMEBACK_ROOT. Without one the project API reports `root.configured: false` */
  root?: string;
  /** largest accepted upload to a project's raw/, in GB (default 8, max 50) */
  maxUploadGb?: number;
  /** folder of the user's paired-device registry (BL-065) and personal app icon (BL-092, `icon/`); default FRAMEBACK_HOME or ~/.frameback */
  devicesHome?: string;
  /** tests: providers, connections and times of publishing (BL-132) */
  publish?: Partial<PublisherOptions>;
  /** take the readings of the history of results in the background (BL-152). Only `frameback serve`: whoever merely starts a server asks nobody anything */
  history?: boolean;
  /** BL-167 trial: live rounds from a manifest (`serve --live-trial`); off by default */
  liveTrial?: boolean;
}

export interface RunningServer {
  port: number;
  url: string;
  registry: Registry;
  /** set in share mode */
  share?: {
    /** primary reviewer key: unlocks only the first review registered on this server (M1) */
    key: string;
    /** owner key (EP-006 §9): print it only in the terminal, never hand it to a reviewer or an API response */
    ownerKey: string;
    /** public per-process suffix of the cookie names (BL-084) */
    cookieId: string;
    mode: ShareMode;
    expiresAt: number;
    listening: string[];
    /** reviewer links for one review: the key unlocks only that review (and the next versions it follows) */
    links(rid?: string): ShareLink[];
    /** owner links (terminal only) */
    ownerLinks(rid?: string): ShareLink[];
  };
  close(): Promise<void>;
}

const HOST = "127.0.0.1";
/** Listen address of the main listener. Only the container image overrides it (FRAMEBACK_BIND=0.0.0.0). */
const BIND = process.env.FRAMEBACK_BIND || HOST;
const here = path.dirname(fileURLToPath(import.meta.url));

/** Root of the package: `dist/cli/` (built) and `src/server|cli/` (tsx) are both two levels below it. */
export const packageRoot = path.resolve(here, "..", "..");

/** `dist/web` of this package, or undefined when the UI has not been built. */
export function findWebDir(): string | undefined {
  const dir = path.join(packageRoot, "dist", "web");
  return existsSync(path.join(dir, "index.html")) ? dir : undefined;
}

function listen(server: http.Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

/**
 * Listen on 127.0.0.1; in share mode also on each private address chosen by `detectNetwork` (never 0.0.0.0).
 * Rejects with the listen error of 127.0.0.1 (e.g. EADDRINUSE).
 */
export async function startServer(opts: StartServerOptions = {}): Promise<RunningServer> {
  const registry = new Registry();
  let shareConfig: ShareConfig | undefined;
  let net: ShareNetwork | undefined;
  if (opts.share) {
    const conflict = shareBindConflict(BIND);
    if (conflict) throw new Error(conflict);
    const mode: ShareMode = opts.share === true ? "lan" : opts.share;
    const ttl = Math.min(MAX_SHARE_TTL_HOURS, opts.shareTtlHours ?? DEFAULT_SHARE_TTL_HOURS);
    net = opts.shareNetwork ?? (await detectNetwork(mode));
    const keys = newShareKeys();
    // M1: the primary reviewer key unlocks only the first review registered; every other review gets its own key
    const grants = new ReviewerGrants(keys.key, () => registry.list()[0]?.rid, [keys.ownerKey]);
    shareConfig = { ...keys, grants, hosts: net.accepted, listen: new Set([HOST]), expiresAt: Date.now() + ttl * 3_600_000, mode };
  }
  let port = 0;
  const cfg = shareConfig;
  const projectsRoot = opts.root ?? (process.env.FRAMEBACK_ROOT || undefined);
  // I3: the chain's manifest search stops at the projects root (a manifest planted above it is never used)
  const liftCeiling = projectsRoot ? addChainCeiling(await fs.realpath(projectsRoot).catch(() => path.resolve(projectsRoot))) : () => {};
  const providers = builtinProviders();
  if (providers.has("fake")) console.error(`frameback: ${FAKE_PROVIDER_ENV}=1: the fake publishing provider is available (it publishes nothing; for tests and demos only).`);
  const background = new AbortController();
  const app = createApp({
    registry,
    history: opts.history ? background.signal : undefined,
    publish: { providers, connections: new ConnectionStore(opts.devicesHome ?? framebackHome(), process.env, projectsRoot), ...opts.publish },
    webDir: opts.serveWeb === false ? undefined : findWebDir(),
    dev: opts.dev,
    share: cfg,
    root: projectsRoot,
    space: opts.space,
    uploads: opts.maxUploadGb !== undefined ? { maxUploadBytes: Math.floor(parseMaxUploadGb(opts.maxUploadGb) * GIB) } : undefined,
    shareLinks: net && cfg ? (rid) => reviewerLinks(rid) : undefined,
    devices: cfg ? new DeviceStore(opts.devicesHome ?? framebackHome()) : undefined,
    iconHome: opts.devicesHome ?? framebackHome(),
    live: opts.liveTrial ? {} : undefined,
  });

  /** Reviewer links for `rid`, with the key scoped to that review (M1); without `rid`, the primary key's review. */
  const reviewerLinks = (rid?: string): ShareLink[] => shareLinks(net!.links, port, rid === undefined ? cfg!.key : cfg!.grants!.keyFor(rid), rid);

  const servers: http.Server[] = [];
  const close = () =>
    Promise.all([
      ...servers.map(
        (s) =>
          new Promise<void>((done) => {
            s.close(() => done());
            s.closeAllConnections();
          }),
      ),
      (app.locals.closeLive as (() => Promise<void>) | undefined)?.(),
    ]).then(() => undefined);

  const main = http.createServer(app);
  servers.push(main);
  if (!isLoopbackBind(BIND)) {
    console.error(
      `frameback: WARNING: listening on ${BIND}, not loopback. The API has no authentication: anyone who can reach ` +
        `this port can read your videos and act as the reviewer. Only do this inside a container whose port is published ` +
        `on 127.0.0.1, or behind a network you trust.`,
    );
  }
  port = await listen(main, opts.port ?? 0, BIND).catch((e) => {
    background.abort();
    throw e;
  });

  let expiryTimer: NodeJS.Timeout | undefined;
  if (cfg && net) {
    for (const addr of net.listen) {
      const extra = http.createServer(app);
      try {
        await listen(extra, port, addr);
        // an interface that goes away later (wifi change) must not take the process down
        extra.on("error", (e) => process.stderr.write(`frameback: share listener on a network address failed: ${(e as Error).message}\n`));
        servers.push(extra);
        cfg.listen.add(addr);
      } catch (e) {
        process.stderr.write(`frameback: warning: could not share on one network address (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}); skipping it\n`);
      }
    }
    expiryTimer = setTimeout(() => {
      process.stderr.write("frameback: the share links (reviewer and owner) expired: other computers now get 401. This computer keeps working; run `frameback open --share` again (after stopping this server) for a new link. Paired devices (frameback devices pair) keep working.\n");
    }, Math.max(0, cfg.expiresAt - Date.now()));
    expiryTimer.unref();
  }

  return {
    port,
    share: cfg && {
      key: cfg.key,
      ownerKey: cfg.ownerKey!,
      cookieId: cfg.cookieId,
      mode: cfg.mode,
      expiresAt: cfg.expiresAt,
      listening: [...cfg.listen],
      links: reviewerLinks,
      ownerLinks: (rid) => ownerLinks(net!.links, port, cfg.ownerKey!, rid),
    },
    url: `http://${HOST}:${port}`,
    registry,
    close: () => {
      background.abort();
      if (expiryTimer) clearTimeout(expiryTimer);
      liftCeiling();
      return close();
    },
  };
}
