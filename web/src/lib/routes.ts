/**
 * Routes of the project frame (EP-006 §5): `/` Inicio · `/p/<path>/<section>/<piece|sub…>`.
 * `<path>` is the project path relative to the root, segments URL-encoded; it resolves by the LONGEST prefix that is an
 * indexed project (there are no nested projects, so it is unique). Pure; the only side effects are `navigate` and
 * `useLocation` at the bottom.
 */
import { useSyncExternalStore } from "react";

export const SECTIONS = ["review", "publish", "files", "requests"] as const;
export type Section = (typeof SECTIONS)[number];
export const isSection = (v: unknown): v is Section => typeof v === "string" && (SECTIONS as readonly string[]).includes(v);

export type RouteError = "unknown-section" | "no-project" | "not-found";

export type Route =
  | { kind: "home" }
  | { kind: "dashboard" }
  | {
      kind: "project";
      /** project path relative to the root, `/`-separated, decoded */
      project: string;
      section: Section;
      /** piece (review, publish) or sub-path (files), decoded segments */
      rest: string[];
    }
  | { kind: "error"; reason: RouteError; project?: string; section?: string };

function segments(pathname: string): string[] | null {
  const out: string[] = [];
  for (const raw of pathname.split("/")) {
    if (raw === "") continue;
    try {
      out.push(decodeURIComponent(raw));
    } catch {
      return null; // malformed %-sequence
    }
  }
  return out;
}

/** The candidate project paths of a `/p/…` URL, longest first (for a lookup of projects the list did not hold). */
export function projectCandidates(pathname: string): string[] {
  const segs = segments(pathname);
  if (!segs || segs[0] !== "p") return [];
  const rest = segs.slice(1);
  const out: string[] = [];
  for (let n = rest.length; n >= 1; n--) out.push(rest.slice(0, n).join("/"));
  return out;
}

export function parseRoute(pathname: string, isProject: (path: string) => boolean): Route {
  const segs = segments(pathname);
  if (!segs) return { kind: "error", reason: "not-found" };
  if (segs.length === 0) return { kind: "home" };
  if (segs.length === 1 && segs[0] === "dashboard") return { kind: "dashboard" };
  if (segs[0] !== "p" || segs.length < 2) return { kind: "error", reason: "not-found" };
  const rest = segs.slice(1);
  for (let n = rest.length; n >= 1; n--) {
    const project = rest.slice(0, n).join("/");
    if (!isProject(project)) continue;
    const after = rest.slice(n);
    if (after.length === 0) return { kind: "project", project, section: "review", rest: [] };
    if (!isSection(after[0])) return { kind: "error", reason: "unknown-section", project, section: after[0] };
    return { kind: "project", project, section: after[0], rest: after.slice(1) };
  }
  return { kind: "error", reason: "no-project", project: rest.join("/") };
}

const enc = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** `/p/<path>/<section>[/<rest…>]`; the query string is the caller's. */
export function formatRoute(project: string, section: Section, rest: readonly string[] = []): string {
  return `/p/${enc(project)}/${section}${rest.map((s) => `/${encodeURIComponent(s)}`).join("")}`;
}

export const HOME = "/";
/** EP-010: every project's videos by state; its filters live in the query string. */
export const DASHBOARD = "/dashboard";

// ------------------------------------------------------------------ history ----

const NAV_EVENT = "frameback:navigate";

/** Client-side navigation (no reload). `replace` keeps the history entry (compat redirects, defaults). */
export function navigate(to: string, opts: { replace?: boolean } = {}): void {
  if (to === location.pathname + location.search) return;
  history[opts.replace ? "replaceState" : "pushState"](null, "", to);
  window.dispatchEvent(new Event(NAV_EVENT));
}

function subscribe(cb: () => void): () => void {
  window.addEventListener("popstate", cb);
  window.addEventListener(NAV_EVENT, cb);
  return () => {
    window.removeEventListener("popstate", cb);
    window.removeEventListener(NAV_EVENT, cb);
  };
}

/** `pathname + search` of the current URL, live. */
export function useLocation(): string {
  return useSyncExternalStore(subscribe, () => location.pathname + location.search, () => "/");
}

/** A plain left click on a link we own: navigate in place; modified clicks keep the browser's behaviour. */
export function onLinkClick(e: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; preventDefault(): void }, to: string): void {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  navigate(to);
}
