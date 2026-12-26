/** Inicio (EP-006 §6, BL-047): pure helpers for the project list — search, chips, relative time. */
import type { ProjectSummary } from "@core/api";
import { REOPENED } from "./finalState";

/** Case- and accent-insensitive form (NFD, marks removed), the same one the server uses for `?q=`. */
export const normalizeText = (s: string): string => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** Substring match on name + path; an empty query matches everything. */
export function matchesQuery(p: Pick<ProjectSummary, "name" | "path">, query: string): boolean {
  const q = normalizeText(query.trim());
  return !q || normalizeText(p.name).includes(q) || normalizeText(p.path).includes(q);
}

export const filterProjects = <T extends Pick<ProjectSummary, "name" | "path">>(list: readonly T[], query: string): T[] =>
  list.filter((p) => matchesQuery(p, query));

/** Most recent activity first; ties by path. Projects without activity go last. */
export function byActivity<T extends Pick<ProjectSummary, "path" | "activityAt">>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => (b.activityAt ?? "").localeCompare(a.activityAt ?? "") || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export type ChipTone = "review" | "open" | "final" | "legacy" | "invalid" | "template" | "archived";
export interface HomeChip { key: string; text: string; tone: ChipTone }

/** `v07 in review · 2 open`, `Final ✓`, `No template`, `invalid manifest`. */
export function projectChips(p: ProjectSummary): HomeChip[] {
  const out: HomeChip[] = [];
  if (p.manifest === "invalid") out.push({ key: "invalid", text: "invalid manifest", tone: "invalid" });
  else if (p.template === "none") out.push({ key: "legacy", text: "No template", tone: "legacy" });
  if (p.currentVersion != null) out.push({ key: "version", text: `v${String(p.currentVersion).padStart(2, "0")} in review`, tone: "review" });
  if ((p.openComments ?? 0) > 0) out.push({ key: "open", text: `${p.openComments} open`, tone: "open" });
  // BL-127: a reopened final is not done, as in the project's Review list
  if (p.reopenedFinals) out.push({ key: "reopened", text: REOPENED, tone: "open" });
  else if (p.hasFinal) out.push({ key: "final", text: "Final ✓", tone: "final" });
  if (p.archived) out.push({ key: "archived", text: "Archived", tone: "archived" });
  return out;
}

/** Something waits for the owner: open comments. */
export const isPending = (p: ProjectSummary): boolean => (p.openComments ?? 0) > 0;

/** "just now", "5 min ago", "3 h ago", "yesterday", "4 d ago", then a date. "" without a time. */
export function timeAgo(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.floor(h / 24);
  if (d === 1) return "yesterday";
  if (d < 14) return `${d} d ago`;
  const date = new Date(t);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}

/** The folder part of the path ("clientes/acme" for "clientes/acme/spot-1"), "" at the top level. */
export const parentPath = (path: string): string => path.split("/").slice(0, -1).join("/");
