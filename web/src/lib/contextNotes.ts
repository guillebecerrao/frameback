/**
 * Client-side checks for "Add context" (EP-005 §5, BL-068). The server re-validates everything (src/server/context.ts);
 * these only give immediate feedback. Links are never opened or fetched — by the UI or the server.
 */

/** Same limit as the server: the whole file ≤ 64 KB UTF-8. */
export const MAX_CONTEXT_BYTES = 64 * 1024;
export const MAX_LINKS = 50;

export const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;

export interface ParsedLinks {
  urls: string[];
  /** pieces that are not http(s) links */
  invalid: string[];
}

/** Splits pasted text (one link per line, or separated by spaces) into http(s) links; duplicates dropped. */
export function parseLinks(text: string): ParsedLinks {
  const urls: string[] = [];
  const invalid: string[] = [];
  for (const piece of text.split(/\s+/)) {
    if (!piece) continue;
    let ok = false;
    if (/^https?:\/\//i.test(piece) && piece.length <= 2048) {
      try {
        const u = new URL(piece);
        ok = (u.protocol === "http:" || u.protocol === "https:") && !!u.hostname && !u.username && !u.password;
      } catch {
        ok = false;
      }
    }
    if (!ok) invalid.push(piece);
    else if (!urls.includes(piece)) urls.push(piece);
  }
  return { urls, invalid };
}
