/** BL-139: opens a video, a cover or a text from the Review list or from the bar of an open piece. */
import type { ReviewableVideo } from "@core/api";
import { api } from "../api/client";
import { assetHref } from "./assetStatus";
import { writeList } from "./listMemory";
import type { QueueCell, QueueItem } from "./reviewQueue";
import { formatRoute, navigate } from "./routes";

const ridOf = async (project: string, f: { file: string; rid: string | null }) => f.rid ?? (await api.openReview({ path: project, file: f.file })).rid;

export async function openVideo(project: string, item: QueueItem, r: ReviewableVideo): Promise<void> {
  const rid = await ridOf(project, r);
  writeList(project, { last: item.key });
  navigate(`${formatRoute(project, "review", item.view.piece ? [item.view.piece] : [])}?r=${encodeURIComponent(rid)}`);
}

export async function openCell(project: string, item: QueueItem, cell: QueueCell): Promise<void> {
  const a = cell.asset;
  if (a) {
    const rid = a.open ? await ridOf(project, a.open) : null;
    writeList(project, { last: item.key });
    navigate(assetHref(project, item.view.piece!, a, rid));
  } else if (item.view.current?.openable) await openVideo(project, item, item.view.current);
}

/** BL-144: a publication that failed or is in doubt is settled in the piece's Publish page. */
export function openPublish(project: string, item: QueueItem): void {
  writeList(project, { last: item.key });
  navigate(`/p/${encodeURIComponent(project)}/publish/${encodeURIComponent(item.view.piece!)}`);
}
