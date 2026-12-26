import type { FinalRequestView } from "@core/api";
import { finalRequestText, versionOf } from "../lib/finalRequests";
import { formatRoute } from "../lib/routes";

/** BL-164: per piece, the request for a draft's full-quality render and its state (requested, ready, delivered, cancelled). */
export function FinalRequests({ project, requests }: { project: string; requests: Record<string, FinalRequestView> | undefined }) {
  const rows = Object.entries(requests ?? {});
  if (!rows.length) return null;
  return (
    <div className="final-requests" data-final-requests>
      {rows.map(([piece, r]) => (
        <p key={piece} className={`final-request ${r.state}`} data-final-request={piece} data-state={r.state}>
          <strong>{piece}</strong> · {finalRequestText(r)}
          {r.state === "ready" && r.readyFile && (
            <> <a className="btn small" href={`${formatRoute(project, "review", [piece])}?v=${versionOf(r.readyFile) ?? ""}`} data-open-ready={piece}>Open to approve</a></>
          )}
        </p>
      ))}
    </div>
  );
}
