/**
 * EP-009: freeing space and archiving are decisions of the owner in the page, never of an agent. There is no MCP tool and
 * no CLI command for them (tested), the capability `space.manage` leaves `--share` reviewers out, and every request that
 * changes something must come from the page: a browser always sends `Origin` on a POST (app.ts already refuses a foreign
 * one). A program of this computer can forge that header: it runs as the owner and could move the files itself, so this
 * stops an agent from doing it by mistake, not a hostile one (SECURITY.md).
 */
import express, { type Express, type Request, type Response } from "express";
import type { z } from "zod";
import { can } from "./capabilities.js";
import { FinalError } from "./finals.js";
import { principalOf } from "./projects.js";
import { PERMISSION_HELP, isPermissionError } from "./trash.js";

export function spaceRoute(app: Express, method: "get" | "post", url: string, fn: (req: Request, res: Response) => Promise<unknown>): void {
  const run = (req: Request, res: Response, next: (e: unknown) => void) => {
    res.setHeader("Cache-Control", "no-store");
    void (async () => {
      if (!can(principalOf(req, res), "space.manage")) throw new FinalError(403, "forbidden", "not available for this access");
      if (method === "post" && !req.headers.origin) throw new FinalError(403, "forbidden", "only the owner can do this, in the Frameback page: there is no API for agents or scripts");
      const out = await fn(req, res);
      if (!res.headersSent) res.json(out);
    })().catch((e: unknown) => {
      if (res.headersSent) return;
      const code = (e as NodeJS.ErrnoException)?.code;
      if (e instanceof FinalError) return void res.status(e.status).json({ error: e.message, code: e.code, ...e.extra });
      if (code === "ENOSPC" || code === "EDQUOT") return void res.status(507).json({ error: "The disk is full. Nothing was removed.", code: "no_space" });
      if (code === "EROFS") return void res.status(403).json({ error: "That disk is read-only.", code: "forbidden" });
      if (isPermissionError(e)) return void res.status(403).json({ error: PERMISSION_HELP, code: "no_permission" });
      next(e);
    });
  };
  if (method === "get") app.get(url, run);
  else app.post(url, express.json({ limit: "64kb" }), run);
}

export function parseBody<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw new FinalError(400, "invalid_request", `${r.error.issues[0]?.path.join(".") || "body"}: ${r.error.issues[0]?.message ?? "invalid"}`);
  return r.data;
}
