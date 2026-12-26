/** Wording of the late-sidecars notice (BL-119). Pure (sidecars.test.ts). */
import type { ReloadSidecarsResult, SidecarState, SidecarsStatus } from "@core/api";

const pending = (s: SidecarState) => s === "new" || s === "changed";

/** "New transcript available." / "Updated script available." / "New transcript and script available." */
export function sidecarNoticeText(st: SidecarsStatus): string {
  const tl = pending(st.timeline.state), sc = pending(st.script.state);
  const changed = (tl ? st.timeline.state === "changed" : true) && (sc ? st.script.state === "changed" : true);
  const what = tl && sc ? "transcript and script" : tl ? "transcript" : "script";
  return `${changed ? "Updated" : "New"} ${what} available.`;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What loading did, in one sentence, and whether it needs attention (detached comments, or nothing loaded). */
export function reloadSummary(r: ReloadSidecarsResult): { text: string; tone: "info" | "warn" } {
  const { timeline, script } = r.reloaded;
  if (!timeline && !script) {
    return { text: `Nothing was loaded.${r.warnings.length ? ` ${r.warnings[0]}` : ""}`, tone: "warn" };
  }
  const what = timeline && script ? "transcript and script" : timeline ? "transcript" : "script";
  const placed = r.comments.kept + r.comments.moved.length;
  const parts = [`Loaded the new ${what}.`];
  if (placed) parts.push(`${plural(placed, "comment", "comments")} on the script kept ${placed === 1 ? "its" : "their"} place.`);
  if (r.comments.detached.length) {
    parts.push(`${plural(r.comments.detached.length, "comment no longer matches", "comments no longer match")} the new text and ${r.comments.detached.length === 1 ? "is" : "are"} marked detached.`);
  }
  return { text: parts.join(" "), tone: r.comments.detached.length ? "warn" : "info" };
}

// ------------------------------------------------------------------ "Later" (BL-161) ----

type Store = Pick<Storage, "getItem" | "setItem">;
const LATER_KEY = (rid: string) => `frameback:sidecars-later:${rid}`;

/** What the notice is about: the files' dates. A file written again is a new notice. */
export const sidecarsFingerprint = (st: SidecarsStatus) => `${st.timeline.mtime ?? ""}|${st.script.mtime ?? ""}`;

/** "Later" on this review, remembered on this device until a sidecar changes again. */
export function rememberLater(store: Store | null, rid: string, st: SidecarsStatus): void {
  try { store?.setItem(LATER_KEY(rid), sidecarsFingerprint(st)); } catch { /* no storage: it lasts as long as the page */ }
}

export function laterHides(store: Store | null, rid: string, st: SidecarsStatus): boolean {
  try { return store?.getItem(LATER_KEY(rid)) === sidecarsFingerprint(st); } catch { return false; }
}
