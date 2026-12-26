/**
 * EP-010 (BL-148): `GET /api/board`, the videos of every project for the dashboard (contract and rules in core/board.ts).
 * Answered from the disk, without waiting for a provider; only what is past its date is asked about, in the background
 * (`Publisher.confirmDue`). Owner and local client only; a reviewer gets 403.
 */
import { promises as fsp } from "node:fs";
import path from "node:path";
import type { Express } from "express";
import { legacyVersionOf, unifyTags, type BoardMetric, type CachedMetrics, type LinkedPostView, type BoardPiece, type BoardProject, type BoardPublication, type BoardResponse, type DiscoveredProject, type PieceSummary, type PieceTags, type ProjectDetail, type PublicationView } from "../core/index.js";
import { can } from "./capabilities.js";
import { pool, principalOf, sendError, type ProjectIndex } from "./projects.js";
import { readTags } from "./tags.js";
import type { ProjectRef, Publisher } from "./publish/publisher.js";

interface BoardOptions {
  index: ProjectIndex | null;
  detailOf: (abs: string, dp: DiscoveredProject) => Promise<ProjectDetail>;
  publisher: Publisher;
}

const nameOf = (rel: string) => path.posix.basename(rel);

function publicationOf(p: PublicationView, final: { sha256?: string; from: string } | null): BoardPublication {
  return {
    id: p.id,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    when: p.when,
    version: legacyVersionOf(nameOf(p.video.from)),
    current: !!final && (final.sha256 ? final.sha256 === p.video.sha256 : nameOf(final.from) === nameOf(p.video.from)),
    foreign: p.foreign,
    ...(p.confirming ? { confirming: p.confirming } : {}),
    targets: p.targets.map((t) => ({ network: t.network, accountName: t.accountName, state: t.state, url: t.url, error: t.error?.message ?? null })),
  };
}

/** A post made elsewhere is one more publication of its piece. Which version it carries is not known: the final there was when it was linked. */
const linkedOf = (l: LinkedPostView, approvedAt: string | null): BoardPublication => ({
  id: l.id,
  createdAt: l.publishedAt ?? l.createdAt,
  updatedAt: l.createdAt,
  when: l.publishedAt,
  version: null,
  current: !l.foreign && (!approvedAt || Date.parse(approvedAt) <= Date.parse(l.createdAt)),
  foreign: l.foreign,
  linked: true,
  targets: l.targets.map((t) => ({ network: t.network, accountName: t.accountName, state: "published", url: t.url, error: null })),
});

/** The same post followed twice (published from here, and linked after its connection was made again) is one: the newest numbers stay. */
export function onePerPost(all: CachedMetrics[]): BoardMetric[] {
  const found = new Map<string, CachedMetrics>();
  for (const m of all) {
    const key = m.url ? `${m.project}\n${m.piece}\n${m.network}\n${m.url}` : `${m.publication}\n${m.account}\n${m.network}`;
    const other = found.get(key);
    if (!other || (!!m.numbers && (!other.numbers || (m.at ?? "") > (other.at ?? "")))) found.set(key, m);
  }
  return [...found.values()].map(({ project, piece, publication, network, at, publishedAt, numbers }) => ({ project, piece, publication, network, at, publishedAt, numbers }));
}

function pieceOf(project: string, p: PieceSummary, publications: PublicationView[], linked: LinkedPostView[], tags: PieceTags): BoardPiece | null {
  const video = p.artifacts.find((a) => a.artifact === "video");
  const state = video?.finalState ?? null;
  if (!state && !publications.length && !linked.length) return null;
  const covers = (p.assets ?? []).filter((a) => a.artifact !== "post");
  const cover = covers.find((a) => a.thumb && !a.thumb.option)?.thumb ?? null;
  const asset = covers[0], text = p.assets?.find((a) => a.artifact === "post");
  const currentOf = (artifact: string) => p.artifacts.find((a) => a.artifact === artifact)?.current ?? [];
  const chosen = asset?.decision === "chosen" ? currentOf(asset.artifact).find((f) => f.path === asset.thumb?.file)?.path : undefined;
  const options = asset?.decision === "chosen" || asset?.decision === "options" ? asset.open?.file ?? asset.thumb?.file : undefined;
  const draft = text?.decision === "review" ? currentOf("post").find((f) => legacyVersionOf(f.name) === text.version)?.path : undefined;
  const files = [...(video?.current ?? []), ...(video?.previous ?? [])];
  const file = files.find((f) => f.path === state?.source) ?? files[0];
  return {
    project,
    id: p.id,
    ...(p.platforms ? { platforms: p.platforms } : {}),
    thumb: cover ? { file: cover.file, at: cover.mtimeMs } : file ? { file: file.path, at: file.mtime ? Date.parse(file.mtime) : 0 } : null,
    final: state && !state.reopened ? { version: state.version, at: state.approvedAt } : null,
    reopened: !!state?.reopened,
    cover: asset?.decision ?? null,
    text: text?.decision ?? "none",
    // a chosen cover that an agent already archived cannot be approved: its newer options are decided in Review
    settle: { cover: chosen ? { file: chosen, choose: false } : options ? { file: options, choose: true } : null, text: draft ? { file: draft } : null },
    tags,
    publications: [...publications.map((x) => publicationOf(x, video?.final ?? null)), ...linked.map((l) => linkedOf(l, state?.approvedAt ?? null))].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
  };
}

const refsOf = (rootReal: string, projects: DiscoveredProject[]): ProjectRef[] => projects.map((dp) => ({ abs: path.join(rootReal, ...dp.path.split("/")), dp }));

export function mountBoardRoute(app: Express, { index, detailOf, publisher }: BoardOptions): void {
  const read = async (rootReal: string, dp: DiscoveredProject): Promise<{ project: BoardProject; pieces: BoardPiece[] }> => {
    const abs = path.join(rootReal, ...dp.path.split("/"));
    const project: BoardProject = { path: dp.path, name: dp.name, pieces: [], inReview: 0, problem: null };
    let detail: ProjectDetail;
    try {
      detail = await detailOf(abs, dp);
    } catch {
      return { project: { ...project, problem: "project" }, pieces: [] }; // one project never takes the others down
    }
    const [published, tags] = await Promise.all([publisher.project({ abs, dp }).then((p) => publisher.confirmDue({ abs, dp }, p)).catch(() => null), readTags(abs, dp)]);
    if (tags.unreadable) project.tagsUnreadable = true;
    if (!published || published.unreadable.length) project.problem = "publications";
    project.pieces = detail.pieces.map((p) => ({ id: p.id, ...(p.label ? { label: p.label } : {}) }));
    project.inReview = detail.pieces.filter((p) => {
      const video = p.artifacts.find((a) => a.artifact === "video");
      return !!video?.current.length && (!video.finalState || !!video.finalState.reopened);
    }).length;
    const out = published?.publications ?? [], linked = published?.linked ?? [];
    const known = new Set(detail.pieces.map((p) => p.id));
    // published once, and its files are gone: it is still history
    const gone = [...new Set([...out, ...linked].map((x) => x.piece))].filter((id) => !known.has(id)).map((id): PieceSummary => ({ id, format: "reel", declared: false, artifacts: [], assets: [] }));
    project.pieces.push(...gone.map(({ id }) => ({ id })));
    return { project, pieces: [...detail.pieces, ...gone].map((p) => pieceOf(dp.path, p, out.filter((x) => x.piece === p.id), linked.filter((x) => x.piece === p.id), tags.of(p.id))).filter((p) => p !== null) };
  };

  app.get("/api/board", (req, res, next) => {
    void (async () => {
      res.setHeader("Cache-Control", "no-store");
      if (!can(principalOf(req, res), "publish.social")) return sendError(res, 403, "forbidden", "not available for this access");
      if (!index) return void res.json({ root: { configured: false }, truncated: false, projects: [], pieces: [], tagValues: { topic: [], format: [], style: [] }, metrics: null, gathering: { asking: false, error: null } } satisfies BoardResponse);
      const found = await index.get();
      const rootReal = await fsp.realpath(index.root).catch(() => index.root);
      const gathering = publisher.gathering; // before the numbers: the ones it brings meanwhile are seen in the next read
      const [all, known, told] = await Promise.all([
        pool(found.projects, 8, (dp) => read(rootReal, dp)),
        // without them the videos still show
        publisher.cachedMetrics(refsOf(rootReal, found.projects)).catch(() => null),
        publisher.tellsMetrics(),
      ]);
      const pieces = all.flatMap((x) => x.pieces);
      const { tags, values } = unifyTags(pieces.map((p) => p.tags));
      res.json({
        root: { configured: true, error: found.rootError },
        truncated: found.truncated,
        projects: all.map((x) => x.project).sort((a, b) => a.name.localeCompare(b.name)),
        pieces: pieces.map((p, i) => ({ ...p, tags: tags[i] })),
        tagValues: values,
        metrics: known && (told || known.some((m) => m.numbers)) ? onePerPost(known) : null,
        gathering,
      } satisfies BoardResponse);
    })().catch(next);
  });

  // BL-150: opening Performance. It answers at once; the numbers come in the next reads of the board
  app.post("/api/board/metrics", (req, res, next) => {
    void (async () => {
      res.setHeader("Cache-Control", "no-store");
      if (!can(principalOf(req, res), "publish.social")) return sendError(res, 403, "forbidden", "not available for this access");
      if (index && (await publisher.tellsMetrics())) publisher.gatherMetrics(refsOf(await fsp.realpath(index.root).catch(() => index.root), (await index.get()).projects));
      res.status(202).json(publisher.gathering);
    })().catch(next);
  });
}
