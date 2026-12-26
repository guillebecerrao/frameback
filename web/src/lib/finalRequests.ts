/** BL-164: how the request for a draft's full-quality render reads on the piece. Pure (finalRequests.test.ts). */
import type { FinalRequestView } from "@core/api";

const name = (rel: string) => rel.slice(rel.lastIndexOf("/") + 1).replace(/\.round$/, " (live version)");

export function finalRequestText(r: FinalRequestView): string {
  switch (r.state) {
    case "requested": return `Waiting for the full-quality render of ${name(r.file)}`;
    case "ready": return `Full-quality render ${name(r.readyFile ?? "")} is ready to approve: watch it in its review`;
    case "delivered": return `Full-quality render ${name(r.deliveredFile ?? "")} of ${name(r.file)} is the final`;
    case "cancelled": return `Request for ${name(r.file)} cancelled: ${name(r.cancelledBy ?? "another version")} was approved`;
  }
}

/** The `_vNN` number of a versioned file name, or null. */
export function versionOf(rel: string): number | null {
  const m = /_v(\d+)(?:\.[^./]+)?$/.exec(rel);
  return m ? Number(m[1]) : null;
}
