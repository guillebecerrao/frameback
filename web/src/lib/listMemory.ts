/**
 * BL-139: what the Review list remembers. How it was left (filter, order, search, scroll…) lasts as long as the tab, per
 * project; the row size stays on the device.
 */
import { isListFilter, type ListFilter } from "./reviewList";
import { SIZE_STEPS, type ListOrder, type Turn } from "./reviewQueue";

export interface ListMemory {
  filter: ListFilter | null;
  order: ListOrder;
  q: string;
  scroll: number;
  /** groups the owner folded or unfolded */
  folded: Partial<Record<Turn, boolean>>;
  /** what the list showed, in order: previous / next follow it */
  keys: string[];
  /** the piece opened last */
  last: string | null;
}

const EMPTY: ListMemory = { filter: null, order: "turn", q: "", scroll: 0, folded: {}, keys: [], last: null };
const KEY = (project: string) => `frameback:review-list:${project}`;
const SIZE_KEY = "frameback:review-row-size";

export function readList(project: string): ListMemory {
  try {
    const v = JSON.parse(sessionStorage.getItem(KEY(project)) ?? "{}") as Partial<ListMemory>;
    return {
      filter: isListFilter(v.filter) ? v.filter : null,
      order: v.order === "number" ? "number" : "turn",
      q: typeof v.q === "string" ? v.q : "",
      scroll: Number(v.scroll) || 0,
      folded: v.folded && typeof v.folded === "object" ? v.folded : {},
      keys: Array.isArray(v.keys) ? v.keys.filter((k) => typeof k === "string") : [],
      last: typeof v.last === "string" ? v.last : null,
    };
  } catch {
    return EMPTY;
  }
}

export function writeList(project: string, change: Partial<ListMemory>): void {
  try {
    sessionStorage.setItem(KEY(project), JSON.stringify({ ...readList(project), ...change }));
  } catch { /* no storage: the list starts over */ }
}

export function readRowSize(): number {
  try {
    const n = Math.round(Number(localStorage.getItem(SIZE_KEY)));
    return n >= 0 && n <= SIZE_STEPS ? n : 0;
  } catch {
    return 0;
  }
}

export function writeRowSize(step: number): void {
  try { localStorage.setItem(SIZE_KEY, String(step)); } catch { /* private mode */ }
}
