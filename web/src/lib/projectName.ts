/**
 * Project folder names (EP-005 R3, EP-006 §4): `YYYY-MM-DD_<topic>_<situation>`, parts `[a-z0-9]+(-[a-z0-9]+)*`.
 * The UI transliterates what the user types into a valid part (no accents, ñ or uppercase; `-` inside a part, `_` only
 * between parts); the server validates again (src/server/folders.ts). Mirrors NAME_PART / PIECE of core/project.ts
 * (not imported: that module pulls node:fs into the bundle).
 */
export const NAME_PART_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const PIECE_RE = /^(?:reel|yt|feed)(?:-[1-9][0-9]*-[a-z0-9]+(?:-[a-z0-9]+)*)?$/;
export const BASE_PIECES = ["reel", "yt", "feed"] as const;
export const MAX_PART = 60;

const SPECIAL: Record<string, string> = { ñ: "n", ß: "ss", æ: "ae", œ: "oe", ø: "o", đ: "d", ł: "l", þ: "th", ð: "d" };

/** "Entrevista en la Calle — Niño_2" → "entrevista-en-la-calle-nino-2". "" when nothing usable is left. */
export function slugPart(input: string, max = MAX_PART): string {
  const lower = input.toLowerCase();
  let out = "";
  for (const ch of lower) out += SPECIAL[ch] ?? ch;
  out = out
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (out.length > max) out = out.slice(0, max).replace(/-+$/, "");
  return out;
}

/** Today in the device's time zone, YYYY-MM-DD. */
export function today(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

export function isRealDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** The folder name, or null while a part is missing or invalid. */
export function projectFolderName(date: string, topic: string, situation: string): string | null {
  if (!isRealDate(date) || !NAME_PART_RE.test(topic) || !NAME_PART_RE.test(situation)) return null;
  return `${date}_${topic}_${situation}`;
}

/** Where it will be created, as shown before confirming: `clientes/acme/2026-11-22_ia_charla/`. */
export function finalPath(parent: string, name: string): string {
  return `${parent ? `${parent}/` : ""}${name}/`;
}

/** A piece id from a format, a number and a free slug: ("reel", 2, "Backstage") → "reel-2-backstage". */
export function pieceId(format: string, n: number | null, slug: string): string | null {
  if (!(BASE_PIECES as readonly string[]).includes(format)) return null;
  if (n === null && !slug) return format;
  const s = slugPart(slug, 40);
  if (!n || !Number.isInteger(n) || n < 1 || !s) return null;
  const id = `${format}-${n}-${s}`;
  return PIECE_RE.test(id) ? id : null;
}
