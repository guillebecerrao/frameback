/** True when the primary input is a finger (tablet, phone, touch laptop in tablet mode). */
export function isCoarsePointer(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
}
