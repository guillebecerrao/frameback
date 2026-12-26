/**
 * HTTP routes of publishing (EP-008, BL-132; contract in src/core/publish.ts and PROTOCOL §10.11). Capability
 * `publish.social`: the owner and the trusted local client; a reviewer gets 403 before any of this runs, and again here.
 * No route creates, changes or answers a key: connections are made with the CLI on this computer.
 */
import express, { type Express, type Request, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { AllowDuplicates, CONNECTION_NAME, LINKED_POST_ID, PIECE_RE, PUBLICATION_ID, PublishDraft, PublishRequest, PublishSettingsRequest, REF_PATTERN, type Publication } from "../../core/index.js";
import { can } from "../capabilities.js";
import { FinalError } from "../finals.js";
import { principalOf, projectRefs, resolveProject, sendError, type ProjectIndex } from "../projects.js";
import { PublishError } from "./approved.js";
import type { ProjectRef, Publisher } from "./publisher.js";

const Path = z.object({ path: z.string().min(1).max(4096) });
const Id = z.string().regex(PUBLICATION_ID);
const RefreshBody = Path.strict();
const CancelBody = Path.extend({ id: Id }).strict();
const RetryBody = CancelBody.extend({ account: z.string().min(1).max(200), when: PublishDraft.shape.when.removeDefault().optional(), allowDuplicates: AllowDuplicates.optional() }).strict();
const CloseBody = CancelBody.extend({ account: z.string().min(1).max(200), confirm: z.literal(true) }).strict();
const MetricsBody = Path.extend({ refresh: z.boolean().optional() }).strict();
const LinkBody = Path.extend({ piece: z.string().regex(PIECE_RE), ref: z.string().regex(REF_PATTERN), acknowledgeOtherPiece: z.boolean().optional() }).strict();
const UnlinkBody = Path.extend({ id: z.string().regex(LINKED_POST_ID) }).strict();

function parse<S extends z.ZodType>(schema: S, body: unknown): z.infer<S> {
  const r = schema.safeParse(body);
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  throw new PublishError(400, "invalid_request", `${issue?.path.join(".") || "body"}: ${issue?.message ?? "invalid"}`);
}

/** Mounts the routes. Before the `/api` catch-all; capabilities.ts maps them to `publish.social`. */
export function mountPublishRoutes(app: Express, { publisher, index }: { publisher: Publisher; index: ProjectIndex | null }): void {
  const json = express.json({ limit: "1mb" });
  const route = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (!can(principalOf(req, res), "publish.social")) return sendError(res, 403, "forbidden", "not available for this access");
    fn(req, res).catch((e) => {
      if (e instanceof PublishError || e instanceof FinalError) return void res.status(e.status).json({ error: e.message, code: e.code, ...e.extra });
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === "ENOSPC" || code === "EDQUOT") return sendError(res, 507, "no_space", "the disk is full, so this could not be saved");
      if (code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "ELOOP") return sendError(res, 403, "forbidden", "the project's .frameback folder is not readable and writable, so this could not be saved");
      next(e);
    });
  };
  /** Runs `fn` on the project of the request, or answers why there is none. */
  const inProject = async (res: Response, rel: unknown, fn: (p: ProjectRef) => Promise<unknown>) => {
    const p = await resolveProject(index, res, rel);
    if (p) res.json(await fn(p));
  };
  const by = (req: Request, res: Response): Publication["by"] => (principalOf(req, res) === "local" ? "local" : "owner");

  app.get("/api/publish", route(async (_req, res) => res.json(await publisher.overview())));
  app.get("/api/publish/accounts", route(async (req, res) => {
    const name = req.query.connection;
    if (typeof name !== "string" || !CONNECTION_NAME.test(name)) throw new PublishError(400, "invalid_request", "connection is required");
    res.json(await publisher.accounts(name));
  }));

  app.get("/api/project/publish", route(async (req, res) => {
    const piece = req.query.piece;
    if (piece !== undefined && (typeof piece !== "string" || !PIECE_RE.test(piece))) throw new PublishError(400, "invalid_request", "invalid piece");
    await inProject(res, req.query.path, async (p) => {
      const seen = await publisher.project(p, piece);
      return piece ? seen : publisher.confirmDue(p, seen); // the page of a piece asks by itself (`refresh`)
    });
  }));
  app.put("/api/project/publish/settings", json, route(async (req, res) => {
    const { path, confirmChange, ...settings } = parse(PublishSettingsRequest, req.body);
    await inProject(res, path, (p) => publisher.saveSettings(p, settings, confirmChange));
  }));
  app.post("/api/project/publish/validate", json, route(async (req, res) => {
    const draft = parse(PublishDraft, req.body);
    await inProject(res, draft.path, (p) => publisher.validate(p, draft));
  }));
  app.post("/api/project/publish", json, route(async (req, res) => {
    const body = parse(PublishRequest, req.body);
    await inProject(res, body.path, async (p) => {
      const { publication, created } = await publisher.publish(p, body, by(req, res));
      res.status(created ? 202 : 200);
      return publication;
    });
  }));
  app.post("/api/project/publish/refresh", json, route(async (req, res) => {
    await inProject(res, parse(RefreshBody, req.body).path, (p) => publisher.refresh(p));
  }));
  app.post("/api/project/publish/cancel", json, route(async (req, res) => {
    const body = parse(CancelBody, req.body);
    await inProject(res, body.path, (p) => publisher.cancel(p, body.id));
  }));
  app.post("/api/project/publish/retry", json, route(async (req, res) => {
    const body = parse(RetryBody, req.body);
    await inProject(res, body.path, (p) => publisher.retry(p, body.id, body.account, by(req, res), body.when, body.allowDuplicates));
  }));
  app.post("/api/project/publish/close", json, route(async (req, res) => {
    const body = parse(CloseBody, req.body);
    await inProject(res, body.path, (p) => publisher.close(p, body.id, body.account, by(req, res)));
  }));

  // how it is doing, and posts made elsewhere (BL-145): nothing here sends, changes or deletes anything at the provider
  app.post("/api/project/publish/metrics", json, route(async (req, res) => {
    const body = parse(MetricsBody, req.body);
    await inProject(res, body.path, (p) => publisher.metrics(p, body.refresh));
  }));
  // the history of results (BL-152): what is kept, without asking any provider
  app.get("/api/project/publish/history", route(async (req, res) => {
    const piece = req.query.piece;
    if (typeof piece !== "string" || !PIECE_RE.test(piece)) throw new PublishError(400, "invalid_request", "piece is required");
    await inProject(res, req.query.path, (p) => publisher.pieceHistory(p, piece));
  }));
  app.get("/api/publish/history.csv", route(async (_req, res) => {
    const csv = await publisher.exportHistory(index ? await projectRefs(index) : []);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Disposition", 'attachment; filename="frameback-results-history.csv"');
    res.type("text/csv").send(csv);
  }));
  app.get("/api/project/publish/posts", route(async (req, res) => {
    await inProject(res, req.query.path, (p) => publisher.linkable(p));
  }));
  app.post("/api/project/publish/link", json, route(async (req, res) => {
    const body = parse(LinkBody, req.body);
    await inProject(res, body.path, (p) => publisher.link(p, body.piece, body.ref, by(req, res), body.acknowledgeOtherPiece));
  }));
  app.post("/api/project/publish/unlink", json, route(async (req, res) => {
    const body = parse(UnlinkBody, req.body);
    await inProject(res, body.path, (p) => publisher.unlink(p, body.id));
  }));
}
