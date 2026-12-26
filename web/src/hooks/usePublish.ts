/**
 * What a piece has on social networks (BL-134). Read from the disk when the page opens; while something is in progress the
 * provider is asked at the pace the server says, only with the page in sight, and never once everything is settled.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectPublishResponse, PublicationView, PublishOverview } from "@core/publish";
import { api, ApiError } from "../api/client";
import { inProgress, problemText, problemsIn, sentence, waitText } from "../lib/publishTo";

const AFTER_ERROR_S = 30;

export interface PublishState {
  overview: PublishOverview | null;
  /** only the publications of this piece */
  data: ProjectPublishResponse | null;
  /** why it cannot be read; null without access (403) or where this does not exist (404): then there is nothing to say */
  error: string | null;
  reload: () => Promise<void>;
}

export function usePublish(project: string, piece: string): PublishState {
  const [state, setState] = useState<Omit<PublishState, "reload">>({ overview: null, data: null, error: null });
  const current = useRef("");
  current.current = `${project}|${piece}`;
  const reload = useCallback(async () => {
    const key = `${project}|${piece}`;
    try {
      const [overview, data] = await Promise.all([api.publishOverview(), api.projectPublish(project, piece)]);
      if (current.current === key) setState({ overview, data, error: null });
    } catch (e) {
      const quiet = e instanceof ApiError && (e.status === 403 || e.status === 404 || e.status === 0);
      if (current.current === key) setState((s) => ({ ...s, error: quiet ? null : (e as Error).message }));
    }
  }, [project, piece]);
  useEffect(() => { void reload(); }, [reload]);

  const { data } = state;
  const asked = useRef(false);
  const going = !!data && data.refreshAfter !== null && inProgress(data.publications);
  useEffect(() => {
    if (!going) { asked.current = false; return; }
    let live = true;
    let timer = 0;
    const ask = async () => {
      asked.current = true;
      try {
        const all = await api.publishRefresh(project);
        if (live) setState((s) => ({ ...s, data: { ...all, publications: all.publications.filter((p) => p.piece === piece), linked: all.linked.filter((l) => l.piece === piece) } }));
      } catch {
        if (live) plan(AFTER_ERROR_S);
      }
    };
    const plan = (seconds: number) => {
      window.clearTimeout(timer);
      if (document.visibilityState === "visible") timer = window.setTimeout(() => void ask(), seconds * 1000);
    };
    // what is on screen may be old when the page opens or comes back; the server spaces the questions to the provider
    const back = () => { window.clearTimeout(timer); if (document.visibilityState === "visible") plan(0); };
    plan(asked.current ? data!.refreshAfter! : 0);
    document.addEventListener("visibilitychange", back);
    return () => { live = false; window.clearTimeout(timer); document.removeEventListener("visibilitychange", back); };
  }, [going, data, project, piece]);

  return { ...state, reload };
}

/** An error of these routes in words for the person. */
export function publishErrorText(e: unknown): string {
  if (!(e instanceof ApiError)) return (e as Error)?.message ?? "Something went wrong.";
  const wait = e.body?.retryAfter;
  if (e.code === "still_sending" && typeof wait === "number") return `Frameback is sending it, or was when it stopped. Try again in ${waitText(wait)}.`;
  const problems = problemsIn(e.body);
  return problems.length ? problems.map(problemText).join(" ") : sentence(e.message);
}

type OnNetworks = Pick<ProjectPublishResponse, "publications" | "linked">;
const NOTHING: OnNetworks = { publications: [], linked: [] };
const known = new Map<string, OnNetworks>();

/**
 * BL-144: what a project has on social networks, for the Review list: one read of the records on disk each time `when` changes.
 * The provider is never asked and nothing is written. Empty without access. The last answer is kept, so the list opens with it.
 */
export function usePublications(project: string, when: unknown): OnNetworks {
  const [list, setList] = useState(known.get(project) ?? NOTHING);
  useEffect(() => {
    let live = true;
    api.projectPublish(project).then((d) => { known.set(project, d); if (live) setList(d); }, (e) => { if (live && e instanceof ApiError && e.status === 403) setList(NOTHING); });
    return () => { live = false; };
  }, [project, when]);
  // the server is asking whether something past its date went out
  const asking = list.publications.some((p) => p.confirming?.asking);
  useEffect(() => {
    if (!asking) return;
    const id = window.setInterval(() => { if (document.visibilityState === "visible") api.projectPublish(project).then((d) => { known.set(project, d); setList(d); }, () => undefined); }, 3000);
    return () => window.clearInterval(id);
  }, [asking, project]);
  return list;
}
