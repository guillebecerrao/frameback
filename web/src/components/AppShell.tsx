/**
 * The project frame (EP-006 N4): router for `/` and `/p/<path>/<section>/…`, left rail or bottom bar, and the
 * sections. The review view itself is NOT changed: it is rendered by `renderReview` inside the frame.
 */
import { BrandChips } from "./BrandChips";
import { FinalRequests } from "./FinalRequests";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import type { AgentRequestView, FinalState, PieceSummary, ProjectDetail, ProjectSummary, ProjectsResponse, ReviewableVideo } from "@core/api";
import { FRAME_CHANGED, REOPENED, finalSourceOf, stillFinal } from "../lib/finalState";
import { pieceTitles } from "../lib/reviewQueue";
import { api } from "../api/client";
import { usePhoneLayout } from "../hooks/usePhoneLayout";
import { navMode, type NavMode } from "../lib/layout";
import { DASHBOARD, HOME, formatRoute, navigate, onLinkClick, parseRoute, projectCandidates, useLocation, type Route, type Section } from "../lib/routes";
import { DashboardIcon, FolderIcon, HomeIcon, PublishNavIcon, RequestsNavIcon, ReviewNavIcon } from "./icons";
import { NavRail } from "./NavRail";
import { SectionBar } from "./SectionBar";
import { FilesView } from "./FilesView";
import { PublishSection } from "./PublishPackage";
import { ArchiveBar } from "./Archive";
import { AdoptDialog } from "./AdoptDialog";
import { Dashboard } from "./Dashboard";
import { HomeView } from "./HomeView";
import { useRequests } from "./RequestSheet";
import { finishedSince } from "../lib/requestLive";
import { AgentRequestsBar, RequestsSection, useSeen, type ProjectRequests } from "./RequestsView";
import { changedAt, laterIso, unseenDone } from "../lib/agentRequests";
import { PieceBar, ReviewQueue } from "./ReviewQueue";
import { CoverList } from "./CoverReviewList";

export interface NavItem {
  id: "home" | "dashboard" | Section;
  label: string;
  href: string;
  icon: ComponentType;
  current: boolean;
  /** a dot: something waits in this section */
  pending?: boolean;
}

/** What the TopBar needs from the frame (crumb, back link, sections in the `⋯` menu). */
export interface FrameContext {
  mode: NavMode;
  homeHref: string;
  project: ProjectSummary | null;
  piece: string | null;
  pieces: { id: string; label: string; href: string }[];
  /** every piece of the project by id, named as the Review list does */
  pieceNames: Map<string, string>;
  items: NavItem[];
  /** BL-051: the project file of the review on screen (for "Approve as final"), and a reload of the project facts */
  reviewFile?: string | null;
  /** BL-100: files registered as approved finals (`finals[...].from`), to tell a review of an approved version */
  approvedFiles?: string[];
  /** BL-127: the final of the piece on screen and whether it is reopened; null = its video has no final */
  finalState?: FinalState | null;
  refresh?: () => void;
  /** BL-114: the project's requests (the one shared poll), for the places a request is made; null outside a project */
  requests?: ProjectRequests | null;
  /** BL-140: nothing that goes above the section is still loading */
  settled: boolean;
}
const Ctx = createContext<FrameContext | null>(null);
/** null outside the frame (reviewer, bare `frameback open`): the TopBar then renders exactly as before. */
export const useFrame = () => useContext(Ctx);

// ------------------------------------------------------------------ helpers ----

const pieceOfFile = (d: ProjectDetail, file: string) =>
  d.pieces.find((p) => p.artifacts.some((a) => a.artifact === "video" && [...a.current, ...a.previous].some((f) => f.path === file)))?.id ?? null;

/** Pieces that have a video (current or previous) to review. */
function reviewablePieces(d: ProjectDetail | null) {
  return (d?.pieces ?? []).filter((p) => p.artifacts.some((a) => a.artifact === "video" && (a.current.length > 0 || a.previous.length > 0)));
}

/** The project that holds the review `rid` (and its piece), or null when it is a loose review. */
async function findRidProject(rid: string, data: ProjectsResponse): Promise<{ project: string; piece: string | null } | null> {
  if (data.otherReviews.some((r) => r.rid === rid)) return null;
  const list = data.projects;
  for (let i = 0; i < list.length; i += 8) {
    const details = await Promise.all(list.slice(i, i + 8).map((p) => api.project(p.path).catch(() => null)));
    for (const [k, d] of details.entries()) {
      const r = d?.reviews.find((x) => x.rid === rid);
      if (d && r) return { project: list[i + k].path, piece: pieceOfFile(d, r.file) };
    }
  }
  return null;
}

/** The project detail; `refresh` re-fetches it (the previous one stays until the new one arrives). */
function useProjectDetail(path: string | null, refresh: string) {
  const [state, setState] = useState<{ path: string; detail: ProjectDetail | null; error: string | null } | null>(null);
  useEffect(() => {
    if (!path) return;
    let cancelled = false;
    api.project(path).then(
      (detail) => { if (!cancelled) setState({ path, detail, error: null }); },
      (e: Error) => { if (!cancelled) setState((s) => (s && s.path === path && s.detail ? s : { path, detail: null, error: e.message })); },
    );
    return () => { cancelled = true; };
  }, [path, refresh]);
  return state && state.path === path ? state : null;
}

/** BL-086: a review that is still going on (not superseded by a new version, not closed) and can be opened. */
const isLive = (r: ReviewableVideo) => !!r.review && !r.missing && r.openable && r.review.state !== "delivered" && r.review.state !== "closed";

/** `/p/<project>/review?list=1`: the list of the Review section, even when a single live review would open directly. */
export const reviewListHref = (project: string) => `${formatRoute(project, "review")}?list=1`;

// ---------------------------------------------------------------- the frame ----

interface FramedAppProps {
  data: ProjectsResponse;
  /** the review view, unchanged (App.tsx) */
  renderReview: (rid: string) => ReactNode;
  splash: (title: string, text?: string) => ReactNode;
}

export function FramedApp({ data, renderReview, splash }: FramedAppProps) {
  const loc = useLocation();
  const url = useMemo(() => new URL(loc, location.origin), [loc]);
  const rid = url.searchParams.get("r");
  const [extra, setExtra] = useState<string[]>([]);
  const [checked, setChecked] = useState<string | null>(null);
  const known = useMemo(() => new Set([...data.projects.map((p) => p.path), ...extra]), [data.projects, extra]);
  const route = parseRoute(url.pathname, (p) => known.has(p));

  // A project the page of the list did not hold (the index paginates): ask the server before saying "not found".
  const needsLookup = route.kind === "error" && route.reason === "no-project" && checked !== url.pathname;
  useEffect(() => {
    if (!needsLookup) return;
    let cancelled = false;
    void (async () => {
      for (const cand of projectCandidates(url.pathname)) {
        const d = await api.project(cand).catch(() => null);
        if (cancelled) return;
        if (d) { setExtra((x) => [...x, d.project.path]); break; }
      }
      if (!cancelled) setChecked(url.pathname);
    })();
    return () => { cancelled = true; };
  }, [needsLookup, url.pathname]);

  // Old link `/?r=<rid>`: a video inside a project lands on its project route; a loose one opens as always.
  const compat = route.kind === "home" && !!rid;
  const [compatResult, setCompatResult] = useState<{ rid: string; found: { project: string; piece: string | null } | null } | null>(null);
  useEffect(() => {
    if (!compat || !rid) return;
    let cancelled = false;
    void findRidProject(rid, data).then((found) => { if (!cancelled) setCompatResult({ rid, found }); });
    return () => { cancelled = true; };
  }, [compat, rid, data]);
  const resolved = compat && compatResult?.rid === rid ? compatResult : null;
  useEffect(() => {
    if (resolved?.found) navigate(`${formatRoute(resolved.found.project, "review", resolved.found.piece ? [resolved.found.piece] : [])}?r=${encodeURIComponent(resolved.rid)}`, { replace: true });
  }, [resolved]);
  if (compat) {
    if (!resolved) return <>{splash("Loading…")}</>;
    if (!resolved.found) return <>{renderReview(rid!)}</>; // loose review: no project frame
    return <>{splash("Loading…")}</>;
  }
  if (needsLookup) return <>{splash("Loading…")}</>;

  return <ProjectFrame route={route} search={url.searchParams} data={data} renderReview={renderReview} />;
}

function ProjectFrame({ route, search, data, renderReview }: { route: Route; search: URLSearchParams; data: ProjectsResponse; renderReview: (rid: string) => ReactNode }) {
  const { landscape, w } = usePhoneLayout();
  const mode = navMode({ landscape, width: w });
  const projectPath = route.kind === "project" ? route.project : null;
  const rid = search.get("r");
  // BL-051: bumped after "Approve as final" (and once for a review opened after the facts were read)
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((t) => t + 1), []); // stable: the list's 30 s timer must not restart on every render
  // re-read the project when the section or the open review changes, so the Review list shows reviews just opened
  const detailState = useProjectDetail(projectPath, route.kind === "project" ? `${route.section}|${rid ?? ""}|${tick}` : String(tick));
  const detail = detailState?.detail ?? null;
  const summary = projectPath ? data.projects.find((p) => p.path === projectPath) ?? detail?.project ?? null : null;

  // the piece of the section: the URL's, or the one the review `rid` belongs to
  const urlPiece = route.kind === "project" && route.section !== "files" ? route.rest[0] ?? null : null;
  const ridPiece = detail && rid ? pieceOfFile(detail, detail.reviews.find((r) => r.rid === rid)?.file ?? "") : null;
  const piece = urlPiece ?? ridPiece;
  // Publish / Files / Projects forget the piece in the URL: remember the last one per project so "Review" comes back to it
  const lastPiece = useRef(new Map<string, string>());
  if (projectPath && piece) lastPiece.current.set(projectPath, piece);
  const navPiece = piece ?? (projectPath ? lastPiece.current.get(projectPath) ?? null : null);

  // BL-123: the owner opened this review (first open only, recorded on the server; the frame is owner / local only)
  useEffect(() => {
    if (rid) void api.markSeen(rid).catch(() => {});
  }, [rid]);

  // BL-112: the agent requests of the project, polled once here for the bar, the nav dot and the Requests section
  const [me, setMe] = useState<boolean | null>(null);
  const mayAsk = me === true;
  useEffect(() => {
    let live = true;
    api.me().then((who) => live && setMe(who.capabilities.includes("request.create")), () => live && setMe(false));
    return () => { live = false; };
  }, []);
  const polled = useRequests(projectPath ?? "", mayAsk && !!projectPath);
  const { seen, markSeen } = useSeen(projectPath, polled.data?.seenAt);
  const reqs: ProjectRequests = { allowed: mayAsk, data: polled.data, error: polled.error, reload: polled.reload, seen, markSeen, watch: polled.watch };
  const hasNews = useMemo(() => unseenDone(polled.data?.requests ?? [], seen).length > 0, [polled.data, seen]);

  // BL-136: the package of a piece shows the answers to its requests (a refusal and its reason): opening it marks them seen
  const answersOf = route.kind === "project" && route.section === "publish" && !rid && route.rest.length === 1 ? route.rest[0] : null;
  const lastAnswer = (polled.data?.requests ?? []).reduce<string | null>((at, r) => (r.state === "done" || r.state === "declined" ? laterIso(at, changedAt(r)) : at), null);
  useEffect(() => {
    if (projectPath && answersOf && lastAnswer) void api.markProjectSeen({ path: projectPath, piece: answersOf }).catch(() => {});
  }, [projectPath, answersOf, lastAnswer]);

  // the detail is read again when something changes; the list of projects only when the page loads
  const openComments = detail?.project.openComments ?? summary?.openComments ?? 0;
  const items: NavItem[] = useMemo(() => {
    const out: NavItem[] = [{ id: "home", label: "Projects", href: HOME, icon: HomeIcon, current: route.kind === "home" }, { id: "dashboard", label: "Dashboard", href: DASHBOARD, icon: DashboardIcon, current: route.kind === "dashboard" }];
    if (projectPath) {
      const secs: [Section, string, ComponentType][] = [["review", "Review", ReviewNavIcon], ["publish", "Publish", PublishNavIcon], ["files", "Files", FolderIcon]];
      if (mayAsk) secs.push(["requests", "Requests", RequestsNavIcon]);
      for (const [id, label, icon] of secs) {
        // inside a review, "Review" (and the crumb) go back to the list of the section (BL-086)
        const inReview = id === "review" && route.kind === "project" && route.section === "review" && !!rid;
        out.push({
          id, label, icon,
          href: inReview ? reviewListHref(projectPath) : formatRoute(projectPath, id, (id === "review" || id === "publish") && navPiece ? [navPiece] : []),
          current: route.kind === "project" && route.section === id,
          pending: (id === "review" && openComments > 0) || (id === "requests" && hasNews),
        });
      }
    }
    return out;
  }, [route, projectPath, navPiece, openComments, rid, mayAsk, hasNews]);

  const pieces = useMemo(
    () => reviewablePieces(detail).map((p) => ({ id: p.id, label: p.label ?? p.id, href: formatRoute(projectPath ?? "", "review", [p.id]) })),
    [detail, projectPath],
  );
  const names = useMemo(() => pieceTitles(detail?.pieces ?? []), [detail]);
  // template projects: only current/previous versions (what the server approves); legacy ones (BL-086 reviewables) get
  // the button too, disabled with "Adopt the template first"
  const reviewFile = detail && rid
    ? detail.reviews.find((r) => r.rid === rid)?.file ?? (detail.project.template !== "v1" ? detail.reviewables?.find((r) => r.rid === rid)?.file : null) ?? null
    : null;
  // a review registered after the project facts were read (opened on demand): read them again, once per rid
  const refetchedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!detail || !rid || reviewFile || refetchedFor.current === rid) return;
    refetchedFor.current = rid;
    setTick((t) => t + 1);
  }, [detail, rid, reviewFile]);
  const approvedFiles = useMemo(
    () => (detail?.pieces ?? []).flatMap((p) => p.artifacts.map(finalSourceOf).filter((f): f is string => !!f)), // BL-107: only the current pointer decides
    [detail],
  );
  const finalState = detail?.pieces.find((p) => p.id === piece)?.artifacts.find((a) => a.artifact === "video")?.finalState ?? null;
  useEffect(() => {
    const onChange = () => setTick((t) => t + 1);
    window.addEventListener(FRAME_CHANGED, onChange);
    return () => window.removeEventListener(FRAME_CHANGED, onChange);
  }, []);
  // BL-114: a request turned Done / Declined: re-read the project once so its delivery (new files, versions) shows
  const lastReqs = useRef<AgentRequestView[] | null>(null);
  useEffect(() => {
    const next = polled.data?.requests ?? null;
    if (finishedSince(lastReqs.current, next)) setTick((t) => t + 1);
    lastReqs.current = next;
  }, [polled.data]);
  // BL-140: what goes above a section (the piece bar, the requests) is already there, or will not be
  const settled = !!detailState && me !== null && (!me || !!polled.data || !!polled.error);
  const ctx: FrameContext = { mode, homeHref: HOME, project: summary, piece, pieces, pieceNames: names, items, reviewFile, approvedFiles, finalState, refresh, requests: projectPath ? { ...reqs, pieces: detail?.pieces } : null, settled };

  // g p → Projects, g d → Dashboard, g 1/2/3/4 → Review / Publish / Files / Requests. Capture phase so the `1/2/3` of the layout never also fires.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(() => {
    let armed = 0;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.repeat) return;
      if (document.querySelector('[aria-modal="true"]')) { armed = 0; return; }
      const t = e.target as HTMLElement | null;
      if (t?.matches?.("input, textarea, select, [contenteditable='true']")) { armed = 0; return; }
      const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
      if (armed && Date.now() - armed < 1500) {
        armed = 0;
        const to = key === "p" ? HOME : key === "d" ? DASHBOARD : (["1", "2", "3", "4"].indexOf(key) >= 0 ? itemsRef.current.find((i) => i.id === (["review", "publish", "files", "requests"] as const)[Number(key) - 1])?.href : undefined);
        if (key === "p" || key === "d" || "1234".includes(key)) {
          e.preventDefault();
          e.stopPropagation();
          if (to) navigate(to);
        }
        return;
      }
      armed = key === "g" && !e.shiftKey ? Date.now() : 0;
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // focus the section's h1 when the section changes (not on first load)
  const h1 = useRef<HTMLHeadingElement>(null);
  const sectionKey = route.kind === "project" ? `${route.project}|${route.section}` : route.kind;
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    h1.current?.focus({ preventScroll: true });
  }, [sectionKey]);

  const title =
    route.kind === "home" ? "Projects"
    : route.kind === "dashboard" ? "Dashboard"
    : route.kind === "error" ? "Not found"
    : `${summary?.name ?? route.project} · ${route.section === "review" ? "Review" : route.section === "publish" ? "Publish" : route.section === "requests" ? "Requests" : "Files"}`;

  let body: ReactNode;
  if (route.kind === "home") body = <HomeView initial={data} />;
  else if (route.kind === "dashboard") body = <Dashboard search={search} />;
  else if (route.kind === "error") {
    body = (
      <NotFound
        title={route.reason === "unknown-section" ? "That section does not exist" : route.reason === "no-project" ? "Project not found" : "Page not found"}
        text={route.reason === "unknown-section" ? `“${route.section}” is not a section of this project.` : route.reason === "no-project" ? `There is no project at “${route.project}”.` : undefined}
      />
    );
  } else if (route.section === "review") {
    body = <ReviewSection project={route.project} piece={urlPiece} rid={rid} v={search.get("v")} list={search.get("list") === "1"} detail={detail} loadError={detailState?.error ?? null} renderReview={renderReview} />;
  } else if (route.section === "requests") {
    // BL-112: the requests, their state and the agent's notes, apart from the form
    body = <RequestsSection key={route.project} projectPath={route.project} reqs={reqs} pieces={detail?.pieces} />;
  } else if (route.section === "files") {
    // BL-048: the Files section; the sub-path after /files/ is the folder (the reviewer never gets the frame)
    const project = route.project;
    body = (
      <FilesView
        projectPath={project}
        dir={route.rest.join("/")}
        onDirChange={(d) => navigate(formatRoute(project, "files", d ? d.split("/") : []))}
        onBack={mode === "bottom" ? () => navigate(HOME) : undefined}
        onOpenReview={async (file, known) => {
          const id = known ?? (await api.openReview({ path: project, file })).rid;
          navigate(`${formatRoute(project, "review")}?r=${encodeURIComponent(id)}`);
        }}
      />
    );
  } else {
    // BL-061: the publishing package per piece (/publish = every piece, /publish/<piece> = its package);
    // BL-059: `?r=` opens an asset review in place (covers / post text), `/publish/<piece>/covers` lists its covers
    body = rid
      ? <div className="review-slot" key={rid}>{renderReview(rid)}</div>
      : route.rest[1] === "covers" && route.rest[0]
        ? <CoverList project={route.project} piece={route.rest[0]} detail={detail} loadError={detailState?.error ?? null} />
        : <PublishSection projectPath={route.project} piece={route.rest[0] ?? null} onBack={mode === "bottom" ? () => navigate(HOME) : undefined} />;
  }

  // BL-139: the pieces around the open one, and its own parts; a loose video is known by its file
  const inPublish = route.kind === "project" && route.section === "publish";
  const openPiece = route.kind !== "project" || mode === "none" || (inPublish ? !route.rest[0] : route.section !== "review" || !rid)
    ? null
    : piece ?? detail?.reviewables?.find((r) => r.rid === rid)?.file ?? null;
  const openPieceLoading = route.kind === "project" && !detail && !detailState?.error && mode !== "none" && (inPublish ? !!route.rest[0] : route.section === "review" && !!rid);
  const openPart = !inPublish ? "video" : route.rest[1] === "covers" ? "cover" : rid ? "text" : null;

  // EP-010: the bar has the sections of the project, or, out of one, the general views
  const showBar = mode === "bottom" && route.kind !== "error";
  const general = (i: NavItem) => i.id === "home" || i.id === "dashboard";
  const showRail = mode === "rail-wide" || mode === "rail-narrow";
  return (
    <Ctx.Provider value={ctx}>
      <div className="shell" data-nav={mode}>
        {showRail && <NavRail items={items} wide={mode === "rail-wide"} />}
        <div className="shell-main">
          <h1 className="sr-only" tabIndex={-1} ref={h1}>{title}</h1>
          {projectPath && detail?.project.template === "none" && <AdoptBar projectPath={projectPath} />}
          {projectPath && !rid && <ArchiveBar key={`archive:${projectPath}`} projectPath={projectPath} />}
          {/* BL-112: on every section but Requests itself and an open review (its nav item carries the dot there) */}
          {route.kind === "project" && route.section !== "requests" && !rid && <AgentRequestsBar projectPath={route.project} reqs={reqs} pieces={detail?.pieces} />}
          {openPiece && projectPath && detail && <PieceBar key={projectPath} project={projectPath} rows={detail.reviewables ?? []} pieces={detail.pieces} current={openPiece} part={openPart} backHref={inPublish ? reviewListHref(projectPath) : null} />}
          {/* BL-140: its place is held while the pieces are read, so that nothing below moves when it comes */}
          {openPieceLoading && <div className="piece-bar" aria-hidden />}
          {body}
        </div>
        {showBar && <SectionBar items={items.filter((i) => general(i) !== (route.kind === "project"))} />}
      </div>
    </Ctx.Provider>
  );
}

// ----------------------------------------------------------------- sections ----

/** BL-053: a legacy project (no template) offers the adoption plan; the page reloads after a change. */
function AdoptBar({ projectPath }: { projectPath: string }) {
  const [open, setOpen] = useState(false);
  const changed = useRef(false);
  return (
    <div className="banner info adopt-bar">
      <span>This project does not use the folder template yet.</span>
      <button className="btn small" onClick={() => setOpen(true)}>Adopt template…</button>
      {open && (
        <AdoptDialog
          projectPath={projectPath}
          onChanged={() => { changed.current = true; }}
          onClose={() => { setOpen(false); if (changed.current) location.reload(); }}
        />
      )}
    </div>
  );
}

function NotFound({ title, text }: { title: string; text?: string }) {
  return (
    <div className="page">
      <h2>{title}</h2>
      {text && <p className="muted">{text}</p>}
      <p><a className="btn primary" href={HOME} onClick={(e) => onLinkClick(e, HOME)}>Back to Projects</a></p>
    </div>
  );
}

interface ReviewSectionProps {
  project: string;
  piece: string | null;
  rid: string | null;
  v: string | null;
  /** `?list=1`: show the list even when a single live review would open directly */
  list: boolean;
  detail: ProjectDetail | null;
  loadError: string | null;
  renderReview: (rid: string) => ReactNode;
}

/**
 * Review: the existing review view for `?r=`; the review of a piece (`/review/<piece>`, opened on demand); otherwise
 * the list of what can be reviewed (BL-086) — or, when the project has a single live review, that review directly.
 */
function ReviewSection({ project, piece, rid, v, list, detail, loadError, renderReview }: ReviewSectionProps) {
  const [error, setError] = useState<string | null>(null);
  const wanted = useMemo(() => {
    if (!detail || rid || !piece) return null;
    const p = detail.pieces.find((x) => x.id === piece);
    const video = p?.artifacts.find((a) => a.artifact === "video");
    if (!p || !video) return { piece: p?.id ?? piece, file: null as string | null };
    const all = [...video.current, ...video.previous];
    const file = (v ? all.find((f) => f.asset?.version === Number(v)) : null) ?? video.current[0] ?? video.previous[0];
    return { piece: p.id, file: file?.path ?? null };
  }, [detail, rid, piece, v]);
  // covers / post text (EP-004) live in Publish: the Review section lists videos
  const rows = (detail?.reviewables ?? []).filter((r) => !r.subject);
  const live = rows.filter(isLive);
  const direct = !rid && !piece && !list && live.length === 1 ? live[0] : null;

  /** opens `file` (its rid, or open-review) and goes to its review; `replace` for the automatic openings */
  const open = async (file: string, known: string | null, replace: boolean, isCancelled: () => boolean = () => false) => {
    try {
      const id = known ?? (await api.openReview({ path: project, file })).rid;
      if (isCancelled()) return;
      const p = detail ? pieceOfFile(detail, file) : null;
      navigate(`${formatRoute(project, "review", p ? [p] : [])}?r=${encodeURIComponent(id)}`, { replace });
    } catch (e) {
      if (!isCancelled()) setError((e as Error).message);
    }
  };

  useEffect(() => {
    if (!detail) return;
    const target = wanted?.file ? { file: wanted.file, rid: detail.reviews.find((r) => r.file === wanted.file)?.rid ?? null } : direct ? { file: direct.file, rid: direct.rid } : null;
    if (!target) return;
    let cancelled = false;
    void open(target.file, target.rid, true, () => cancelled);
    return () => { cancelled = true; };
  }, [detail, wanted, direct?.file, project]);

  // the URL names a review but not its piece (or a stale one): make the URL canonical
  useEffect(() => {
    if (!detail || !rid || piece) return;
    const file = detail.reviews.find((r) => r.rid === rid)?.file;
    const p = file ? pieceOfFile(detail, file) : null;
    if (p) navigate(`${formatRoute(project, "review", [p])}?r=${encodeURIComponent(rid)}`, { replace: true });
  }, [detail, rid, piece, project]);

  if (rid) return <div className="review-slot" key={rid}>{renderReview(rid)}</div>;
  if (loadError) return <NotFound title="Cannot load this project" text={loadError} />;
  if (error) return <NotFound title="Cannot open this video" text={error} />;
  if (!detail) return <div className="page"><p className="muted">Loading…</p></div>;
  if (wanted && !wanted.file) return <div className="page"><h2>Review</h2><p className="muted">{piece && !wanted.piece ? `There is no piece “${piece}” in this project.` : "There is no video to review in this project yet."}</p></div>;
  if (wanted || direct) return <div className="page"><p className="muted">Opening the review…</p></div>;
  return (
    <>
      <BrandChips brands={detail.brands} />
      <FinalRequests project={project} requests={detail.finalRequests} />
      <ReviewQueue key={project} project={project} rows={rows} pieces={detail.pieces} />
    </>
  );
}
