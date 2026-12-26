/**
 * EP-010 (BL-149): the tags of the pieces (PROTOCOL §9.16; rules in core/tags.ts).
 *
 *   <context>/etiquetas/<piece>.json    {topic?, format?, style?}: lists of short values. Written by the agent, only read here
 *   .frameback/tags.json                {version: 1, pieces: {"<piece>": {topic?, format?, style?}}}: what the owner settled. Written only here
 *
 *   POST /api/project/tags {path, piece, tags: {topic?, format?, style?}} -> 200 {tags}
 *
 * Capability `review.open`, like what the owner saw or settled in the Review list: the owner and the local client only.
 */
import { constants as FS, promises as fsp } from "node:fs";
import path from "node:path";
import express, { type Express } from "express";
import { z } from "zod";
import { FRAMEBACK_DIR, MAX_TAGS_PER_FIELD, MAX_TAG_CHARS, PIECE_RE, cleanTag, cleanTags, mergeTags, parseTags, type DiscoveredProject, type PieceTags, type TagValues } from "../core/index.js";
import { can } from "./capabilities.js";
import { framebackDirIsPlain, writeFramebackJson } from "./frameback-dir.js";
import { plainDir } from "./finals.js";
import { pool, principalOf, resolveProject, sendError, type ProjectIndex } from "./projects.js";

export const PROPOSED_TAGS_DIR = "etiquetas";
export const OWNER_TAGS_FILE = "tags.json";
const MAX_PROPOSED_BYTES = 16 * 1024;
const MAX_OWNER_BYTES = 2 * 1024 * 1024;
const MAX_FILES = 1000;

type Settled = Record<string, Partial<TagValues>>;

/** The JSON of a small plain file; undefined when there is none. Throws when it cannot be read. */
async function readJson(file: string, max: number): Promise<unknown> {
  let fh;
  try {
    fh = await fsp.open(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > max) throw new Error("not a small plain file");
    return JSON.parse(await fh.readFile("utf8"));
  } finally {
    await fh.close();
  }
}

/** Throws when the file is there and cannot be read: it is never taken for "nothing settled", nor written over. */
async function readSettled(projectReal: string): Promise<Settled> {
  if (!(await framebackDirIsPlain(projectReal))) throw new Error("not a plain folder");
  const raw = await readJson(path.join(projectReal, FRAMEBACK_DIR, OWNER_TAGS_FILE), MAX_OWNER_BYTES);
  if (raw === undefined) return {};
  const pieces = (raw as { pieces?: unknown } | null)?.pieces;
  if (!pieces || typeof pieces !== "object" || Array.isArray(pieces)) throw new Error("damaged");
  return Object.fromEntries(Object.entries(pieces).filter(([id]) => PIECE_RE.test(id)).map(([id, t]) => [id, parseTags(t)]));
}

async function readProposed(projectReal: string, dp: DiscoveredProject): Promise<Settled> {
  const dir = await plainDir(projectReal, `${dp.layout.context}/${PROPOSED_TAGS_DIR}`, false).catch(() => null);
  if (!dir) return {};
  const names = (await fsp.readdir(dir).catch(() => [])).filter((n) => n.endsWith(".json") && PIECE_RE.test(n.slice(0, -5))).slice(0, MAX_FILES);
  // a proposal that cannot be read is no proposal: the piece shows as untagged
  return Object.fromEntries(await pool(names, 8, async (n) => [n.slice(0, -5), parseTags(await readJson(path.join(dir, n), MAX_PROPOSED_BYTES).catch(() => null))] as const));
}

/** `unreadable`: what the owner settled cannot be read, so only proposals show. */
export async function readTags(projectReal: string, dp: DiscoveredProject): Promise<{ of: (piece: string) => PieceTags; unreadable: boolean }> {
  const [proposed, settled] = await Promise.all([readProposed(projectReal, dp), readSettled(projectReal).catch(() => null)]);
  return { of: (piece) => mergeTags(proposed[piece] ?? {}, settled?.[piece] ?? {}), unreadable: settled === null };
}

const Values = z.array(z.string().max(MAX_TAG_CHARS * 4).refine((v) => cleanTag(v) !== null, `must be 1 to ${MAX_TAG_CHARS} characters of text`)).max(MAX_TAGS_PER_FIELD).transform(cleanTags);
const Body = z
  .object({
    path: z.string().min(1).max(4096),
    piece: z.string().max(80).regex(PIECE_RE),
    /** only the fields named change; an empty list = none applies */
    tags: z.object({ topic: Values.optional(), format: Values.optional(), style: Values.optional() }).strict().refine((t) => Object.values(t).some((v) => v !== undefined), "at least one field"),
  })
  .strict();

const queue = new Map<string, Promise<unknown>>();

export function mountTagsRoute(app: Express, { index }: { index: ProjectIndex | null }): void {
  app.post("/api/project/tags", express.json({ limit: "16kb" }), (req, res, next) => {
    void (async () => {
      res.setHeader("Cache-Control", "no-store");
      if (!can(principalOf(req, res), "review.open")) return sendError(res, 403, "forbidden", "not available for this access");
      const b = Body.safeParse(req.body);
      if (!b.success) return sendError(res, 400, "invalid_request", `${b.error.issues[0]?.path.join(".") || "body"}: ${b.error.issues[0]?.message ?? "invalid"}`);
      const found = await resolveProject(index, res, b.data.path);
      if (!found) return;
      const real = await fsp.realpath(found.abs);
      const { piece, tags } = b.data;
      // one write at a time per project: two devices that settle two pieces both stay
      const run = (queue.get(real) ?? Promise.resolve()).catch(() => undefined).then(async () => {
        const settled = await readSettled(real).catch(() => null);
        if (!settled) return false;
        settled[piece] = { ...settled[piece], ...parseTags(tags) };
        await writeFramebackJson(real, OWNER_TAGS_FILE, { version: 1, pieces: settled });
        return true;
      });
      queue.set(real, run);
      if (!(await run)) return sendError(res, 409, "unreadable_tags", `the tags of this project cannot be read (${FRAMEBACK_DIR}/${OWNER_TAGS_FILE}): nothing was written over them`);
      res.json({ tags: (await readTags(real, found.dp)).of(piece) });
    })().catch(next);
  });
}
