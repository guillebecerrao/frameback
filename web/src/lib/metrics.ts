/**
 * How the published posts are doing (BL-145, PROTOCOL §10.11), in words and figures. null is "not available" and is never
 * shown as 0. `viewsByPiece` is for any list of pieces. No DOM (metrics.test.ts).
 */
import type { PostNumbers, PublishedMetrics } from "@core/publish";

const full = new Intl.NumberFormat("en-US");
const short = new Intl.NumberFormat("en-US", { notation: "compact" });

/** "1.2K" */
export const shortCount = (n: number): string => short.format(n);

/** "7.5 s", "1:15" */
export function watchText(seconds: number): string {
  const tenths = Math.round(seconds * 10) / 10;
  if (tenths < 60) return `${tenths} s`;
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const LABELS: [keyof PostNumbers, string][] = [["views", "Views"], ["likes", "Likes"], ["comments", "Comments"], ["shares", "Shares"], ["saves", "Saves"], ["averageWatch", "Average watch"]];

export const numberText = (key: keyof PostNumbers, v: number): string => (key === "averageWatch" ? watchText(v) : full.format(v));

/** Only the ones there are. */
export const numberItems = (n: PostNumbers): [label: string, value: string][] =>
  LABELS.flatMap(([key, label]): [string, string][] => {
    const v = n[key];
    return v === null ? [] : [[label, numberText(key, v)]];
  });

/** Views of each piece on all its networks; a piece without any figure is not in it. */
export function viewsByPiece(posts: PublishedMetrics[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const { piece, numbers } of posts) if (numbers.views !== null) out.set(piece, (out.get(piece) ?? 0) + numbers.views);
  return out;
}
