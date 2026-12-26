import { useCallback, useEffect, useState } from "react";
import type { ProjectsResponse } from "@core/api";
import { ApiError, api } from "../api/client";

export type FrameProbe =
  | { status: "loading" }
  /** the bare review experience: a reviewer link (403), no projects root, or a server that cannot say */
  | { status: "plain" }
  /** BL-047: the server did not answer (network / 5xx): a splash with a retry */
  | { status: "down"; message: string; retry: () => void }
  | { status: "frame"; data: ProjectsResponse };

/**
 * Who is looking? The project frame is for the owner / the local client only. `GET /api/projects` answers 403 to a
 * reviewer, so a 4xx or an unconfigured root leaves the review view exactly as it was before EP-006. An inaccessible
 * root still gets the frame (Inicio explains it); a server that does not answer gets a retry.
 */
export function useFrameProbe(): FrameProbe {
  const [state, setState] = useState<FrameProbe>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => { setState({ status: "loading" }); setAttempt((n) => n + 1); }, []);
  useEffect(() => {
    let cancelled = false;
    api.projects().then(
      (data) => { if (!cancelled) setState(data.root.configured ? { status: "frame", data } : { status: "plain" }); },
      (e: unknown) => {
        if (cancelled) return;
        const down = e instanceof ApiError ? e.status === 0 || e.status >= 500 : true;
        setState(down ? { status: "down", message: e instanceof Error ? e.message : "The server did not answer.", retry } : { status: "plain" });
      },
    );
    return () => { cancelled = true; };
  }, [attempt, retry]);
  return state;
}
