/** EP-009 (BL-147): the routes of archiving (PROTOCOL §9.17). Capability `space.manage`; POSTs only from the page (space-guard.ts). */
import { promises as fsp } from "node:fs";
import type { Express, Request, Response } from "express";
import { z } from "zod";
import { ARCHIVE_PARTS } from "../core/index.js";
import { ArchiveManager, type ArchiveOptions } from "./archive.js";
import { isReleasing, release, releasePlan } from "./archive-release.js";
import type { CleanupDeps } from "./cleanup.js";
import { createFolder, diskView, findDisk, listFolders, type Disks } from "./disks.js";
import { FinalError } from "./finals.js";
import { resolveProject, type ProjectIndex } from "./projects.js";
import { parseBody, spaceRoute } from "./space-guard.js";

const Path = z.string().min(1).max(4096);
const Dest = { disk: z.string().min(1).max(100), folder: z.string().max(2048) };
const Start = z.object({ path: Path, ...Dest, parts: z.array(z.enum(ARCHIVE_PARTS)).min(1).max(ARCHIVE_PARTS.length), confirm: z.literal(true) }).strict();
const Only = z.object({ path: Path }).strict();
const NewFolder = z.object({ path: Path, ...Dest, name: z.string().max(400) }).strict();
const Release = z.object({ path: Path, parts: z.array(z.enum(["originals", "workshop", "versions"])).min(1).max(3), planHash: z.string().regex(/^[0-9a-f]{64}$/), confirm: z.literal(true), noOtherCopy: z.literal(true).optional() }).strict();

export interface ArchiveRoutes {
  archiving: (projectReal: string) => boolean;
}

/** `deps` without `archiving`: it is what this returns. */
export function mountArchiveRoutes(app: Express, deps: CleanupDeps & { index: ProjectIndex | null; disks: Disks; archive?: ArchiveOptions }): ArchiveRoutes {
  const { index, disks } = deps;
  // a copy under way does not block itself; freeing while copying is refused by `archiving`
  const { archiving: _self, ...own } = deps;
  let manager: ArchiveManager | null = null;
  const managerOf = async () => (manager ??= new ArchiveManager(disks, await fsp.realpath(index!.root), { ...own, archiving: isReleasing }, deps.archive));
  const archiving = (projectReal: string) => !!manager?.isRunning(projectReal) || isReleasing(projectReal);
  const cleanupDeps: CleanupDeps = { ...own, archiving };

  const route = (method: "get" | "post", url: string, fn: (m: ArchiveManager, project: NonNullable<Awaited<ReturnType<typeof resolveProject>>>, req: Request, res: Response) => Promise<unknown>) =>
    spaceRoute(app, method, url, async (req, res) => {
      const found = await resolveProject(index, res, method === "get" ? req.query.path : (req.body as { path?: unknown } | undefined)?.path);
      if (found) return fn(await managerOf(), found, req, res);
    });
  const diskOf = async (id: unknown) => {
    const why = disks.unavailable();
    if (why) throw new FinalError(501, "unavailable", why);
    const d = await findDisk(disks, String(id));
    if (!d) throw new FinalError(404, "disk_gone", "that disk is not connected any more");
    return d;
  };

  route("get", "/api/project/archive", (m, p) => m.state(p));
  route("get", "/api/project/archive/copies", (m, p) => m.copies(p));
  route("get", "/api/project/archive/parts", (m, p) => m.parts(p));
  route("get", "/api/archive/disks", async () => {
    const why = disks.unavailable();
    if (why) throw new FinalError(501, "unavailable", why);
    return { disks: await Promise.all((await disks.list()).map(diskView)) };
  });
  route("get", "/api/archive/folders", async (_m, p, req) => listFolders(await diskOf(req.query.disk), String(req.query.folder ?? ""), index!.root, await fsp.realpath(p.abs)));
  route("post", "/api/archive/folders", async (_m, _p, req) => {
    const b = parseBody(NewFolder, req.body);
    return { folder: await createFolder(await diskOf(b.disk), b.folder, b.name, index!.root) };
  });
  route("post", "/api/project/archive/start", async (m, p, req, res) => {
    const b = parseBody(Start, req.body);
    await m.start(p, { disk: b.disk, folder: b.folder, parts: b.parts, principal: String(res.locals.principal) });
    return m.state(p);
  });
  route("post", "/api/project/archive/resume", async (m, p, req) => {
    parseBody(Only, req.body);
    await m.resume(p);
    return m.state(p);
  });
  route("post", "/api/project/archive/cancel", async (m, p, req) => {
    parseBody(Only, req.body);
    return { ...(await m.cancel(p)), state: await m.state(p) };
  });
  route("get", "/api/project/archive/release", (m, p) => releasePlan(m, p, cleanupDeps));
  route("post", "/api/project/archive/release", (m, p, req, res) => {
    const b = parseBody(Release, req.body);
    return release(m, p, { parts: [...new Set(b.parts)], planHash: b.planHash, noOtherCopy: !!b.noOtherCopy, principal: String(res.locals.principal) }, cleanupDeps);
  });
  return { archiving };
}
