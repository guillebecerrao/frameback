/**
 * BL-112: where the agent requests (PROTOCOL §11) and their answers are seen. The project frame polls the list once
 * (`useRequests`, 20 s while visible) and shares it with:
 *   - `AgentRequestsBar`: a strip on every section (not inside an open review): what is open, a link to Requests and
 *     "Ask the agent"; when a request turned Done since the owner last looked, it becomes the Done notice, with the
 *     agent's note and a link to what was delivered.
 *   - `RequestsSection` (`/p/<project>/requests`): every request with its state chip, the agent's note and the delivery.
 * "Seen" is one marker per project kept by the server (BL-136), the same on every device of the owner.
 * Read only: no button here starts or runs anything. Owner / local only (`request.create`), as the routes it reads.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AgentRequestView, AgentRequestsResponse, PieceSummary } from "@core/api";
import {
  KIND_LABELS, STATE_LABELS, changedAt, deliveryOf, laterIso, latestDone, splitRequests, summarize, takeLegacySeen, unseenDone, type Delivery,
} from "../lib/agentRequests";
import { api } from "../api/client";
import { formatRoute, onLinkClick } from "../lib/routes";
import { RequestSheet } from "./RequestSheet";

export interface ProjectRequests {
  /** this access may ask the agent and read the requests */
  allowed: boolean;
  data: AgentRequestsResponse | null;
  error: string | null;
  reload: () => Promise<void>;
  /** what finished up to then was seen by the owner, on any device */
  seen: string | null;
  markSeen: (iso: string | null) => void;
  /** BL-114: a place shows these requests (the shared poll goes to 5 s while one is open); absent outside the frame */
  watch?: (token: string, ids: string[]) => void;
  /** BL-114: the project's pieces, for the link to what a done request delivered */
  pieces?: PieceSummary[];
}

/** The marker of `project`: the server's (it comes with the requests), moved on at once by `markSeen` here. */
export function useSeen(project: string | null, fromServer: string | null | undefined): { seen: string | null; markSeen: (iso: string | null) => void } {
  const [here, setHere] = useState<{ project: string; at: string } | null>(null);
  const mark = useCallback((iso: string | null) => {
    if (!project || !iso) return;
    setHere((h) => ({ project, at: laterIso(h?.project === project ? h.at : null, iso)! }));
    api.markProjectSeen({ path: project, requests: iso }).catch(() => {}); // not saved: the notice shows again later
  }, [project]);
  useEffect(() => { if (project) mark(takeLegacySeen(project)); }, [project, mark]);
  return { seen: laterIso(fromServer, here?.project === project ? here?.at : null), markSeen: mark };
}

export const routesOf = (project: string) => ({
  review: (piece: string, v: number | null) => `${formatRoute(project, "review", [piece])}${v != null ? `?v=${v}` : ""}`,
  publish: (piece: string) => formatRoute(project, "publish", [piece]),
});

function when(iso: string | null): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

const titleOf = (r: AgentRequestView) => `${KIND_LABELS[r.kind]}${r.pieces.length ? ` · ${r.pieces.join(", ")}` : ""}`;

// ---------------------------------------------------------------------------------------- the bar ----

export function AgentRequestsBar({ projectPath, reqs, pieces }: { projectPath: string; reqs: ProjectRequests; pieces: PieceSummary[] | undefined }) {
  const [asking, setAsking] = useState(false);
  const closeSheet = useCallback(() => setAsking(false), []); // BL-117: a stable onClose for the sheet's Modal
  const list = reqs.data?.requests ?? [];
  const news = useMemo(() => unseenDone(list, reqs.seen), [list, reqs.seen]);
  if (!reqs.allowed) return null;
  const href = formatRoute(projectPath, "requests");
  const sheet = asking && <RequestSheet projectPath={projectPath} data={reqs.data} onClose={closeSheet} onSent={() => void reqs.reload()} requestsHref={href} watch={reqs.watch} pieces={pieces} />;

  if (news.length > 0) {
    const r = news[0];
    const d = deliveryOf(r, pieces, routesOf(projectPath));
    return (
      <div className="agent-bar agent-bar--done" role="status" aria-label="The agent finished a request">
        <span className="agent-bar-text agent-done-text">
          <strong className="agent-done-title"><span className="agent-done-check" aria-hidden>✓</span> Done: {titleOf(r)}</strong>
          {r.note ? <span className="agent-done-note">{r.note}</span> : <span className="muted agent-done-note">The agent left no note.</span>}
        </span>
        <span className="agent-bar-actions">
          {d && <a className="btn primary small" href={d.href} onClick={(e) => { reqs.markSeen(latestDone(list)); onLinkClick(e, d.href); }}>Open {d.label}</a>}
          <a className="btn small" href={href} onClick={(e) => onLinkClick(e, href)}>{news.length > 1 ? `See all (${news.length} new)` : "Details"}</a>
          <button type="button" className="btn small agent-bar-dismiss" aria-label="Dismiss: mark as seen" onClick={() => reqs.markSeen(latestDone(list))}>×</button>
        </span>
        {sheet}
      </div>
    );
  }

  const summary = summarize(list);
  return (
    <div className="agent-bar">
      <span className="agent-bar-text">
        <strong>Agent</strong>
        {list.length > 0 ? (
          <a className="agent-bar-link" href={href} onClick={(e) => onLinkClick(e, href)}>{summary || "See requests"}</a>
        ) : (
          <span className="muted">Leave a request for the next agent session</span>
        )}
      </span>
      <button type="button" className="btn primary small agent-bar-btn" onClick={() => setAsking(true)}>Ask the agent</button>
      {sheet}
    </div>
  );
}

// ---------------------------------------------------------------------------- the section ----

export function RequestsSection({ projectPath, reqs, pieces }: { projectPath: string; reqs: ProjectRequests; pieces: PieceSummary[] | undefined }) {
  const [asking, setAsking] = useState(false);
  const closeSheet = useCallback(() => setAsking(false), []); // BL-117: a stable onClose for the sheet's Modal
  // what was news when the section opened stays marked "New" while it is on screen; the marker moves on at once
  const opened = useRef<{ at: string | null } | null>(null);
  if (!opened.current && reqs.data) opened.current = { at: reqs.seen };
  const list = reqs.data?.requests ?? [];
  const latest = latestDone(list);
  useEffect(() => { if (latest) reqs.markSeen(latest); }, [latest]); // eslint-disable-line react-hooks/exhaustive-deps
  const news = useMemo(() => new Set(unseenDone(list, opened.current?.at ?? null).map((r) => r.id)), [list]);
  const { open, finished } = splitRequests(list);
  const routes = routesOf(projectPath);

  if (!reqs.allowed) {
    return <div className="page"><h2>Requests</h2><p className="muted">Only the owner of these projects sees the requests to the agent.</p></div>;
  }
  return (
    <div className="page requests-page">
      <header className="requests-head">
        <h2>Requests</h2>
        <button type="button" className="btn primary" onClick={() => setAsking(true)}>Ask the agent</button>
      </header>
      <p className="muted small requests-lead">What you asked the agent, its state and its note. Frameback never starts the agent: it takes the requests in its next session.</p>
      {reqs.error && (
        <div className="banner warn" role="alert">
          <span>Cannot read the requests: {reqs.error}</span>
          <button type="button" className="btn small" onClick={() => void reqs.reload()}>Try again</button>
        </div>
      )}
      {!reqs.data && !reqs.error && <p className="muted">Loading…</p>}
      {reqs.data && list.length === 0 && (
        <div className="requests-empty">
          <p>No requests yet.</p>
          <p className="muted small">Ask for a first version, variants or something else. When the agent answers, its state and note show up here.</p>
        </div>
      )}
      {open.length > 0 && (
        <section aria-labelledby="req-open">
          <h3 id="req-open">Open ({open.length})</h3>
          <RequestList list={open} news={news} delivery={() => null} />
        </section>
      )}
      {finished.length > 0 && (
        <section aria-labelledby="req-finished">
          <h3 id="req-finished">Finished ({finished.length})</h3>
          <RequestList list={finished} news={news} delivery={(r) => deliveryOf(r, pieces, routes)} />
        </section>
      )}
      {reqs.data?.truncated && <p className="muted small">Showing the newest 100 requests.</p>}
      {asking && <RequestSheet projectPath={projectPath} data={reqs.data} onClose={closeSheet} onSent={() => void reqs.reload()} requestsHref={null} watch={reqs.watch} pieces={pieces} />}
    </div>
  );
}

function RequestList({ list, news, delivery }: { list: AgentRequestView[]; news: Set<string>; delivery: (r: AgentRequestView) => Delivery | null }) {
  return (
    <ul className="agent-list">
      {list.map((r) => {
        const d = delivery(r);
        const at = changedAt(r);
        const isNew = news.has(r.id);
        return (
          <li key={r.id} id={`req-${r.id}`} className={`agent-item agent-item--${r.state}${isNew ? " is-new" : ""}`}>
            <div className="agent-item-head">
              <strong>{titleOf(r)}</strong>
              <span className={`review-chip agent-state agent-state--${r.state}`}>{STATE_LABELS[r.state]}</span>
              {isNew && <span className="review-chip agent-new">New</span>}
              <span className="muted small agent-item-time">Asked {when(r.created)}</span>
            </div>
            <p className="agent-item-text">{r.text}{r.textTruncated ? "…" : ""}</p>
            {r.note ? (
              <div className={`agent-answer agent-answer--${r.state}`}>
                <span className="muted small">{r.agent ?? "Agent"}{at ? ` · ${when(at)}` : ""}</span>
                <p className="agent-answer-note">{r.note}</p>
              </div>
            ) : r.state === "pending" ? (
              <p className="muted small agent-wait">Waiting for the next agent session.</p>
            ) : r.state === "picked" ? (
              <p className="muted small agent-wait">The agent is on it{at ? ` (since ${when(at)})` : ""}.</p>
            ) : null}
            {d && (
              <p className="agent-delivery">
                <a className="btn small" href={d.href} onClick={(e) => onLinkClick(e, d.href)}>Open {d.label}</a>
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}
