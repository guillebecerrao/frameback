/**
 * How the published posts of a project are doing (BL-145): one question to our server for the whole project when a page
 * opens. The server keeps the answer for half an hour; `update` asks the provider again.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ProjectMetrics } from "@core/publish";
import { api } from "../api/client";

/** `watch`: what is published; when it changes the numbers are read again. null = there is nothing to ask. */
export function useMetrics(project: string, watch: string | null): { data: ProjectMetrics | null; busy: boolean; update: () => void } {
  const [state, setState] = useState<{ key: string; data: ProjectMetrics | null; busy: boolean }>({ key: "", data: null, busy: false });
  const last = useRef(0);
  const read = useCallback(async (refresh: boolean) => {
    const turn = ++last.current;
    setState((s) => ({ key: project, data: s.key === project ? s.data : null, busy: true }));
    // without an answer of our own server there is nothing to add: what was on screen stays
    const data = await api.publishMetrics(project, refresh).catch(() => null);
    if (turn === last.current) setState((s) => ({ key: project, data: data ?? s.data, busy: false }));
  }, [project]);
  useEffect(() => {
    if (watch !== null) void read(false);
    return () => { last.current++; };
  }, [read, watch]);
  return { data: state.key === project ? state.data : null, busy: state.busy, update: () => void read(true) };
}
