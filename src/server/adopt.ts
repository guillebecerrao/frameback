/**
 * Adopt the template over HTTP (EP-006 N10/N11, SPEC §8.3): `POST /api/project/adopt/plan` (local and owner, read-only),
 * `POST /api/project/adopt/apply` and `POST /api/project/adopt/undo` (trusted local client ONLY: owner and reviewer get
 * 403 here and in the capability middleware). The work is core/adopt.ts + core/adopt-apply.ts; this file only resolves
 * the project inside the root, maps errors and re-points this server's registry at the moved videos.
 * Nothing absolute leaves the server: plan and result paths are project-relative.
 */
import fsp from "node:fs/promises";
import path from "node:path";
import express, { type Express, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import {
  AdoptError,
  applyAdopt,
  listAdoptLogs,
  logIdOf,
  planAdopt,
  undoAdopt,
  type AdoptErrorCode,
  type LogHeader,
} from "../core/index.js";
import { can } from "./capabilities.js";
import { principalOf, resolveProject, sendError, type ProjectIndex } from "./projects.js";
import type { Registry } from "./registry.js";

const PlanBody = z.object({ path: z.string().min(1).max(4096), includeFinalNamed: z.boolean().optional() });
const ApplyBody = z.object({
  path: z.string().min(1).max(4096),
  planHash: z.string().regex(/^[0-9a-f]{64}$/),
  onlyClean: z.boolean().optional(),
  includeFinalNamed: z.boolean().optional(),
});
const UndoBody = z.object({ path: z.string().min(1).max(4096), log: z.string().min(1).max(512) });

const STATUS: Record<AdoptErrorCode, number> = {
  plan_stale: 409,
  conflicts: 409,
  blocked: 409,
  already_adopted: 409,
  locked: 409,
  busy: 409,
  unfinished: 409,
  no_hash: 400,
  invalid_log: 400,
  nothing_to_do: 409,
  preflight: 409,
  stopped: 409,
};

/** Re-point the registry entries whose video an applied / undone log moved (`forward` = apply direction). */
async function relocateRegistry(registry: Registry, projectAbs: string, logId: string, forward: boolean, alias: string): Promise<void> {
  let h: LogHeader;
  try {
    h = JSON.parse(await fsp.readFile(path.join(projectAbs, ".frameback", "adopt", `${logId}.json`), "utf8")) as LogHeader;
  } catch {
    return;
  }
  const map = new Map<string, string>();
  for (const base of await bases(projectAbs, alias))
    for (const o of h.ops) if (o.op === "move" && o.role !== "review" && o.from) {
      const [a, b] = forward ? [o.from, o.to] : [o.to, o.from];
      map.set(path.join(base, ...a.split("/")), path.join(base, ...b.split("/")));
    }
  registry.relocate((v) => map.get(v) ?? null);
}

export function mountAdoptRoutes(app: Express, opts: { index: ProjectIndex | null; registry: Registry }): void {
  const { index, registry } = opts;
  const alias = (rel: string) => path.join(index?.root ?? "", ...rel.split("/"));
  const guard =
    (action: "adopt.plan" | "adopt.apply" | "adopt.undo"): RequestHandler =>
    (req, res, next) => {
      res.setHeader("Cache-Control", "no-store");
      if (!can(principalOf(req, res), action)) return sendError(res, 403, "forbidden", "not available for this access");
      next();
    };
  const async_ =
    (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
    (req, res, next) => {
      fn(req, res).catch((e) => {
        if (e instanceof AdoptError) return void res.status(STATUS[e.code] ?? 409).json({ error: e.message, code: e.code, details: e.details, log: e.log ?? null });
        next(e);
      });
    };
  const bad = (res: Response, err: z.ZodError) => sendError(res, 400, "invalid_path", `${err.issues[0]?.path.join(".") || "body"}: ${err.issues[0]?.message ?? "invalid"}`);

  app.post(
    "/api/project/adopt/plan",
    guard("adopt.plan"),
    express.json({ limit: "16kb" }),
    async_(async (req, res) => {
      const body = PlanBody.safeParse(req.body);
      if (!body.success) return bad(res, body.error);
      const found = await resolveProject(index, res, body.data.path);
      if (!found) return;
      const plan = await planAdopt(found.abs, { includeFinalNamed: body.data.includeFinalNamed });
      const logs = await listAdoptLogs(found.abs);
      res.json({ ...plan, path: found.dp.path, logs });
    }),
  );

  app.post(
    "/api/project/adopt/apply",
    guard("adopt.apply"),
    express.json({ limit: "16kb" }),
    async_(async (req, res) => {
      const body = ApplyBody.safeParse(req.body);
      if (!body.success) return bad(res, body.error);
      const found = await resolveProject(index, res, body.data.path);
      if (!found) return;
      try {
        const r = await applyAdopt(found.abs, { planHash: body.data.planHash, onlyClean: body.data.onlyClean, includeFinalNamed: body.data.includeFinalNamed });
        await relocateRegistry(registry, found.abs, r.id, true, alias(found.dp.path));
        res.json(r);
      } catch (e) {
        // a stop mid-way moved part of the project: keep this server's open reviews pointing at the right files
        if (e instanceof AdoptError && e.log) await relocatePartial(registry, found.abs, e.log, alias(found.dp.path));
        throw e;
      }
    }),
  );

  app.post(
    "/api/project/adopt/undo",
    guard("adopt.undo"),
    express.json({ limit: "16kb" }),
    async_(async (req, res) => {
      const body = UndoBody.safeParse(req.body);
      if (!body.success) return bad(res, body.error);
      const found = await resolveProject(index, res, body.data.path);
      if (!found) return;
      const id = logIdOf(body.data.log);
      try {
        const r = await undoAdopt(found.abs, id);
        await relocateRegistry(registry, found.abs, id, false, alias(found.dp.path));
        res.json(r);
      } catch (e) {
        if (e instanceof AdoptError && e.log) await relocatePartial(registry, found.abs, e.log, alias(found.dp.path));
        throw e;
      }
    }),
  );
}

/** after a partial apply / undo: point each registered video at whichever of its two paths exists now */
async function relocatePartial(registry: Registry, projectAbs: string, log: string, alias: string): Promise<void> {
  let h: LogHeader;
  try {
    h = JSON.parse(await fsp.readFile(path.join(projectAbs, ...log.split("/")), "utf8")) as LogHeader;
  } catch {
    return;
  }
  const pairs: [string, string][] = [];
  for (const base of await bases(projectAbs, alias))
    for (const o of h.ops) if (o.op === "move" && o.role !== "review" && o.from) pairs.push([path.join(base, ...o.from.split("/")), path.join(base, ...o.to.split("/"))]);
  const exists = async (p: string) => !!(await fsp.lstat(p).catch(() => null));
  const now = new Map<string, string>();
  for (const [a, b] of pairs) {
    if (await exists(b)) now.set(a, b);
    else if (await exists(a)) now.set(b, a);
  }
  registry.relocate((v) => now.get(v) ?? null);
}

/** the project path as the registry may hold it: as resolved, real (/var vs /private/var) and under the root as given */
async function bases(projectAbs: string, alias: string): Promise<string[]> {
  const real = await fsp.realpath(projectAbs).catch(() => projectAbs);
  return [...new Set([path.resolve(projectAbs), real, path.resolve(alias)])];
}
