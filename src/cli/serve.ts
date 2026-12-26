/** `frameback serve` — start the server without a video, over a projects root (EP-006 N2). */
import { promises as fs } from "node:fs";
import path from "node:path";
import { DEV_UI_PORT } from "../server/app.js";
import { startServer } from "../server/index.js";
import { systemDisks } from "../server/disks.js";
import { openBrowser } from "./browser.js";
import { devicesNotice } from "./devices.js";
import { DEFAULT_SHARE_TTL_HOURS, exposureWarning, shareWarning, type ShareMode } from "../server/share.js";
import { formatOwnerShare } from "./open.js";

export interface ServeCommandOptions {
  /** projects root; default FRAMEBACK_ROOT */
  root?: string;
  port: number;
  open: boolean;
  dev?: boolean;
  /** reach the root from the owner's other devices; only the owner link is printed (serve has no review to share) */
  share?: ShareMode;
  shareTtl?: number;
  /** largest accepted upload to raw/, in GB (default 8, max 50) */
  maxUploadGb?: number;
  /** BL-167 trial: compose live rounds from `<folder>/manifest.json` and stream them to the owner (`/live?dir=<folder>`) */
  liveTrial?: boolean;
}

const PORT_SPAN = 10;
const HOST = "127.0.0.1";

/** The root as an absolute directory path; a clear error when it is missing or not a directory. */
export async function resolveRoot(arg: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const given = arg ?? (env.FRAMEBACK_ROOT || undefined);
  if (!given) throw new Error("no projects root: pass --root <dir> or set FRAMEBACK_ROOT");
  const abs = path.resolve(given);
  const st = await fs.stat(abs).catch(() => null);
  if (!st?.isDirectory()) throw new Error(`the projects root '${given}' is not a directory`);
  return fs.realpath(abs);
}

async function portFree(port: number): Promise<boolean> {
  try {
    await fetch(`http://${HOST}:${port}/api/health`, { signal: AbortSignal.timeout(800) });
    return false; // something answers: another Frameback or another program

  } catch {
    return true; // nothing answers
  }
}

export async function serveCommand(opts: ServeCommandOptions): Promise<void> {
  const root = await resolveRoot(opts.root);
  for (let port = opts.port; port <= opts.port + PORT_SPAN; port++) {
    if (!(await portFree(port))) continue;
    let server;
    try {
      server = await startServer({ port, serveWeb: !opts.dev, dev: opts.dev, root, share: opts.share, shareTtlHours: opts.shareTtl, maxUploadGb: opts.maxUploadGb, space: { disks: systemDisks }, history: true, liveTrial: opts.liveTrial });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EADDRINUSE") continue;
      throw e;
    }
    console.log(`Frameback: ${server.url}/`);
    console.log(`Projects root: ${root}`);
    if (opts.liveTrial) console.log(`Live trial: ${server.url}/live?dir=<folder with manifest.json, relative to the root>`);
    if (server.share) {
      // Run as a service (`frameback service install`), stderr goes to a log file: the owner link (a credential) must
      // not be written there. The service is entered with paired devices instead.
      if (process.env.FRAMEBACK_SERVICE === "1") console.error("frameback: running as a service: the owner link is not printed; open Frameback from a paired device (`frameback devices pair`)");
      else for (const line of formatOwnerShare(server.share.ownerLinks())) console.error(line);
      for (const line of shareWarning(opts.shareTtl ?? DEFAULT_SHARE_TTL_HOURS, false, "root")) console.error(line);
      for (const line of exposureWarning(server.share.mode, server.share.listening)) console.error(line);
      console.error(await devicesNotice());
    }
    if (opts.dev) console.error(`frameback: dev mode — the API is served here, the UI comes from the Vite dev server (port ${DEV_UI_PORT})`);
    if (opts.open) await openBrowser(`${server.url}/`);
    const shutdown = () => void server.close().then(() => process.exit(0));
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    return; // the listening server keeps the process alive
  }
  throw new Error(`no free port in ${opts.port}–${opts.port + PORT_SPAN} (use --port)`);
}
