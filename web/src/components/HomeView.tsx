/**
 * Inicio (EP-006 §6, BL-047): the projects by recent activity, search, chips, a pending signal and quick actions.
 * Phone first: the whole card is one tap target (opens the live review); Files is a second, equally big target.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ProjectsResponse, ProjectSummary } from "@core/api";
import { ApiError, api } from "../api/client";
import { byActivity, filterProjects, isPending, projectChips, timeAgo } from "../lib/home";
import { formatRoute, onLinkClick } from "../lib/routes";
import { requestsChip } from "../lib/agentRequests";
import { NewProjectButton } from "./NewProjectSheet";

const DEBOUNCE_MS = 150;

type Load = { status: "ok" } | { status: "loading" } | { status: "error"; message: string };

export function HomeView({ initial }: { initial: ProjectsResponse }) {
  const [data, setData] = useState<ProjectsResponse>(initial);
  const [load, setLoad] = useState<Load>({ status: "ok" });
  const [extra, setExtra] = useState<ProjectSummary[]>([]); // pages after the first
  const [cursor, setCursor] = useState<string | null>(initial.cursor);
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [remote, setRemote] = useState<{ q: string; list: ProjectSummary[] } | null>(null);
  const [moreBusy, setMoreBusy] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  // debounce the query (150 ms)
  useEffect(() => {
    const t = setTimeout(() => setQuery(input.trim()), DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [input]);

  const reload = useCallback(() => {
    setLoad((l) => (l.status === "error" ? { status: "loading" } : l));
    api.projects().then(
      (d) => { setData(d); setExtra([]); setCursor(d.cursor); setRemote(null); setLoad({ status: "ok" }); },
      (e: unknown) => setLoad({ status: "error", message: e instanceof ApiError || e instanceof Error ? e.message : "Cannot load the projects." }),
    );
  }, []);

  // fresh activity when Inicio is shown and when the app comes back to the foreground (the phone's home-screen icon)
  useEffect(() => {
    reload();
    const onVisible = () => { if (document.visibilityState === "visible") reload(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [reload]);

  const loaded = useMemo(() => byActivity([...data.projects, ...extra]), [data.projects, extra]);
  const complete = cursor === null;
  // a search over an index that did not fit in one page is asked of the server (same normalisation)
  const needsRemote = !!query && !complete;
  useEffect(() => {
    if (!needsRemote) return;
    let cancelled = false;
    api.projects({ q: query }).then((d) => { if (!cancelled) setRemote({ q: query, list: byActivity(d.projects) }); }, () => { /* keep the local matches */ });
    return () => { cancelled = true; };
  }, [needsRemote, query]);

  const shown = !query ? loaded : needsRemote && remote?.q === query ? remote.list : filterProjects(loaded, query);
  const loadMore = async () => {
    if (!cursor) return;
    setMoreBusy(true);
    try {
      const d = await api.projects({ cursor });
      setExtra((x) => [...x, ...d.projects]);
      setCursor(d.cursor);
    } catch (e) {
      setLoad({ status: "error", message: (e as Error).message });
    } finally {
      setMoreBusy(false);
    }
  };

  const rootError = data.root.error;
  const pendingTotal = loaded.filter(isPending).length;

  return (
    <div className="page home">
      <header className="home-head">
        <h2>Projects</h2>
        {pendingTotal > 0 && !query && <span className="home-pending-total">{pendingTotal} with open comments</span>}
        {/* BL-067: owner / local only (the button asks /api/me) */}
        <NewProjectButton rootConfigured={data.root.configured} />
      </header>

      {load.status === "error" && (
        <div className="banner warn" role="alert">
          <span>Cannot refresh the list: {load.message}</span>
          <button type="button" className="btn small" onClick={reload}>Try again</button>
        </div>
      )}
      {!data.root.configured && (
        <div className="banner info" role="status">
          <span>No projects root is set. Start Frameback with <code>--root &lt;folder&gt;</code> (or <code>FRAMEBACK_ROOT</code>) to list your projects here.</span>
        </div>
      )}
      {data.root.configured && rootError && (
        <div className="banner warn" role="alert">
          <span>The projects root (root) cannot be read: {rootError}</span>
          <button type="button" className="btn small" onClick={reload}>Try again</button>
        </div>
      )}
      {data.truncated && (
        <div className="banner info" role="status"><span>The folder is large: the list may be incomplete.</span></div>
      )}

      {(loaded.length > 0 || input) && (
        <div className="home-search" role="search">
          <input
            ref={searchRef}
            type="search"
            className="home-search-input"
            placeholder="Search projects"
            aria-label="Search projects by name or folder"
            value={input}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            enterKeyHint="search"
            onChange={(e) => setInput(e.target.value)}
          />
          {input && <button type="button" className="home-search-clear" aria-label="Clear search" onClick={() => { setInput(""); setQuery(""); searchRef.current?.focus(); }}>×</button>}
        </div>
      )}

      {shown.length === 0 && query && <p className="muted home-empty">No projects match “{query}”.</p>}
      {loaded.length === 0 && !query && data.root.configured && !rootError && <p className="muted home-empty">No projects found under the root yet.</p>}

      <ul className="home-list">
        {shown.map((p) => <ProjectCard key={p.path} p={p} />)}
      </ul>
      {!query && cursor && (
        <p className="home-more">
          <button type="button" className="btn big" disabled={moreBusy} onClick={() => void loadMore()}>{moreBusy ? "Loading…" : `Show more (${data.total - loaded.length} left)`}</button>
        </p>
      )}

      {data.otherReviews.length > 0 && !query && (
        <section aria-label="Other reviews">
          <h3>Other reviews</h3>
          <ul className="home-list">
            {data.otherReviews.map((r) => (
              <li key={r.rid} className="home-card">
                <a className="home-card-main" href={`/?r=${encodeURIComponent(r.rid)}`}>
                  <strong className="home-card-name">{r.videoName}</strong>
                  <span className="muted home-card-path">{r.state} · {r.counts.total} comments</span>
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function ProjectCard({ p }: { p: ProjectSummary }) {
  const review = formatRoute(p.path, "review");
  const files = formatRoute(p.path, "files");
  const chips = projectChips(p);
  const pending = isPending(p);
  // BL-112: the agent's requests at a glance; "Agent: done" until the owner has seen them, on any device
  const agent = requestsChip(p.requests, p.requests?.seenAt ?? null);
  const requests = formatRoute(p.path, "requests");
  const ago = timeAgo(p.activityAt);
  return (
    <li className={`home-card${pending ? " is-pending" : ""}`}>
      <a className="home-card-main" href={review} onClick={(e) => onLinkClick(e, review)} aria-label={`${p.name}${pending ? `, ${p.openComments} open comments` : ""}: open the review`}>
        <span className="home-card-top">
          {pending && <span className="home-dot" aria-hidden />}
          <strong className="home-card-name">{p.name}</strong>
          {ago && <time className="muted home-card-time" dateTime={p.activityAt ?? undefined} title={p.activityAt ? new Date(p.activityAt).toLocaleString() : undefined}>{ago}</time>}
        </span>
        <span className="muted home-card-path">{p.path}</span>
        {chips.length > 0 && (
          <span className="home-chips">
            {chips.map((c) => <span key={c.key} className={`home-chip home-chip--${c.tone}`}>{c.text}</span>)}
          </span>
        )}
      </a>
      <span className="home-actions">
        <a className="btn" href={review} onClick={(e) => onLinkClick(e, review)}>Review</a>
        <a className="btn" href={files} onClick={(e) => onLinkClick(e, files)}>Files</a>
      </span>
      {agent && (
        <span className="home-agent">
          <a className={`home-chip home-chip--${agent.tone} home-agent-chip`} href={requests} onClick={(e) => onLinkClick(e, requests)} aria-label={`${p.name}: ${agent.text}. See the requests`}>
            {agent.tone === "agent-done" && <span aria-hidden>✓</span>}{agent.text}
          </a>
        </span>
      )}
    </li>
  );
}

