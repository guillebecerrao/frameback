/**
 * Post text of a piece — `<topic>_<situation>_<piece>_post_vNN.md` (EP-004, BL-057, PROTOCOL §10.4).
 *
 * Restricted Markdown: one block per `## <platform>` heading; each block body is PLAIN TEXT, shown exactly as written
 * (never rendered as Markdown or HTML). At most 64 KB. Pure functions with no Node dependencies, so the web UI can
 * import them too.
 */
import { CONTROL_CHARS, POST_BLOCK_ID_PATTERN, SCRIPT_LIMITS, type ScriptTarget } from "./schema.js";

export const POST_LIMITS = {
  /** whole file, in bytes (UTF-8) */
  maxBytes: 64 * 1024,
  /** platform blocks per file */
  blocks: 50,
} as const;

/**
 * Known platform limits, in characters (code points). Exceeding one is a warning, never an error: the reviewer sees a
 * counter and decides (EP-004 §4). Unknown block ids have no limit.
 */
export const POST_PLATFORM_LIMITS: Readonly<Record<string, number>> = Object.freeze({
  instagram: 2200,
  tiktok: 2200,
  "youtube-title": 100,
  "youtube-description": 5000,
  linkedin: 3000,
});

/** Id of the text written before the first heading (or of a file without headings): the whole post. */
export const POST_DEFAULT_BLOCK = "post";

export interface PostBlock {
  /** `instagram`, `youtube-title`…; `post` for text before the first heading */
  id: string;
  /** the heading as written (`YouTube title`); null for the `post` block without heading */
  heading: string | null;
  /** the body as plain text: LF line breaks, leading and trailing blank lines removed, nothing else touched */
  text: string;
  /** 1-based line of the heading in the file (of the first body line for the `post` block) */
  line: number;
  /** characters as platforms count them (code points) */
  chars: number;
  /** known platform limit, or null */
  limit: number | null;
}

export type PostProblem = "too_large" | "invalid_utf8" | "control_chars" | "bad_heading" | "duplicate_block" | "too_many_blocks";

export type PostParse =
  | { ok: true; blocks: PostBlock[]; warnings: string[] }
  | { ok: false; code: PostProblem; reason: string; line?: number };

/** Characters as the platforms count them: Unicode code points (an emoji made of several code points counts each). */
export function countChars(text: string): number {
  let n = 0;
  for (const _ of text) n++;
  return n;
}

/**
 * Block id of a heading: accents removed, lower case, every run of other characters → `-`, trimmed.
 * `Instagram` → `instagram`, `YouTube title` → `youtube-title`, `TikTok ` → `tiktok`. Null when nothing valid is left
 * or the id is longer than 40 characters.
 */
export function postBlockId(heading: string): string | null {
  const id = heading
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return POST_BLOCK_ID_PATTERN.test(id) ? id : null;
}

/** `## Heading` (ATX level 2 only; optional closing `#`s). `###` and deeper are body text. */
const HEADING_RE = /^##[ \t]+(.*?)[ \t]*(?:#+[ \t]*)?$/;
const isBlank = (line: string) => line.trim() === "";

/**
 * Parse a post text file. Accepts the raw bytes (size checked before decoding, invalid UTF-8 refused) or a string.
 * Errors: `too_large` (> 64 KB), `invalid_utf8`, `control_chars` (anything but TAB/LF/CR in C0/C1), `bad_heading`
 * (a heading that yields no valid id), `duplicate_block` (two headings with the same id, or a `## Post` heading next to
 * text before the first heading), `too_many_blocks` (> 50). Empty blocks and blocks over a known platform limit are
 * warnings. An empty file is valid and has no blocks.
 */
export function parsePost(input: string | Uint8Array): PostParse {
  let text: string;
  if (typeof input === "string") {
    if (new TextEncoder().encode(input).length > POST_LIMITS.maxBytes) return tooLarge();
    text = input;
  } else {
    if (input.length > POST_LIMITS.maxBytes) return tooLarge();
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(input);
    } catch {
      return { ok: false, code: "invalid_utf8", reason: "the post text is not valid UTF-8" };
    }
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  text = text.replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const ctl = lines.findIndex((l) => CONTROL_CHARS.test(l));
  if (ctl >= 0) return { ok: false, code: "control_chars", reason: `line ${ctl + 1} has control characters (plain text only)`, line: ctl + 1 };

  interface Raw { id: string; heading: string | null; line: number; body: string[] }
  const raws: Raw[] = [];
  let current: Raw = { id: POST_DEFAULT_BLOCK, heading: null, line: 1, body: [] };
  for (let i = 0; i < lines.length; i++) {
    const m = HEADING_RE.exec(lines[i]);
    if (!m) {
      current.body.push(lines[i]);
      continue;
    }
    const heading = m[1];
    const id = postBlockId(heading);
    if (!id) return { ok: false, code: "bad_heading", reason: `line ${i + 1}: heading "${heading.slice(0, 60)}" gives no valid block id (letters and digits, at most 40)`, line: i + 1 };
    raws.push(current);
    current = { id, heading, line: i + 1, body: [] };
  }
  raws.push(current);

  const blocks: PostBlock[] = [];
  const warnings: string[] = [];
  const seen = new Map<string, number>();
  for (const r of raws) {
    let a = 0;
    let b = r.body.length;
    while (a < b && isBlank(r.body[a])) a++;
    while (b > a && isBlank(r.body[b - 1])) b--;
    const body = r.body.slice(a, b).join("\n");
    if (r.heading === null && body === "") continue; // nothing before the first heading
    const line = r.heading === null ? a + 1 : r.line;
    if (seen.has(r.id)) {
      return { ok: false, code: "duplicate_block", reason: `line ${line}: block "${r.id}" already starts at line ${seen.get(r.id)}`, line };
    }
    seen.set(r.id, line);
    const chars = countChars(body);
    const limit = Object.prototype.hasOwnProperty.call(POST_PLATFORM_LIMITS, r.id) ? POST_PLATFORM_LIMITS[r.id] : null;
    if (body === "") warnings.push(`block "${r.id}" is empty`);
    if (limit != null && chars > limit) warnings.push(`block "${r.id}": ${chars} characters, over the ${limit} limit of the platform`);
    blocks.push({ id: r.id, heading: r.heading, text: body, line, chars, limit });
  }
  if (blocks.length > POST_LIMITS.blocks) return { ok: false, code: "too_many_blocks", reason: `${blocks.length} blocks; at most ${POST_LIMITS.blocks}` };
  return { ok: true, blocks, warnings };
}

/** 1-based line of `text` that would start another block in the file (`## …`), or null. */
export function headingLineOf(text: string): number | null {
  const i = text.split(/\r\n|\r|\n/).findIndex((l) => HEADING_RE.test(l));
  return i >= 0 ? i + 1 : null;
}

/** The text of a block as the file keeps it: LF line breaks, no blank lines at the start or the end. */
export function normalizeBlockText(text: string): string {
  const lines = text.split(/\r\n|\r|\n/);
  let a = 0;
  let b = lines.length;
  while (a < b && isBlank(lines[a])) a++;
  while (b > a && isBlank(lines[b - 1])) b--;
  return lines.slice(a, b).join("\n");
}

export interface PostEdit { id: string; text: string }
export type PostEditProblem = PostProblem | "unknown_block" | "heading_line" | "empty_text" | "invalid_text";
export type PostEditResult =
  | { ok: true; text: string; changed: boolean }
  | { ok: false; code: PostEditProblem; reason: string; block?: string; line?: number };

/**
 * BL-137: the file with the text of some blocks replaced. Everything else keeps its exact characters: headings, the
 * blocks that are not in `edits` (known platform or not), blank lines, line breaks and BOM. An edit equal to what the
 * block already says changes nothing. A line that would start another block (`## …`) is refused, never escaped or
 * dropped: the caller tells the person which line it is.
 */
export function editPost(raw: string, edits: readonly PostEdit[]): PostEditResult {
  const before = parsePost(raw);
  if (!before.ok) return { ok: false, code: before.code, reason: before.reason };
  const wanted = new Map<string, string>();
  for (const e of edits) {
    const block = before.blocks.find((b) => b.id === e.id);
    if (!block) return { ok: false, code: "unknown_block", reason: `block "${e.id}" is not in this text`, block: e.id };
    const text = normalizeBlockText(e.text);
    if (text === block.text) continue;
    if (CONTROL_CHARS.test(text)) return { ok: false, code: "control_chars", reason: `block "${e.id}" has control characters (plain text only)`, block: e.id };
    if (/[\ud800-\udfff]/u.test(text)) return { ok: false, code: "invalid_text", reason: `block "${e.id}" has half of a character`, block: e.id }; // UTF-8 would change it
    const line = headingLineOf(text);
    if (line) return { ok: false, code: "heading_line", reason: `line ${line} of block "${e.id}" starts with "## ", which starts another block in the file`, block: e.id, line };
    if (text === "" && block.heading === null) return { ok: false, code: "empty_text", reason: `block "${e.id}" has no heading, so it cannot be left empty`, block: e.id };
    wanted.set(e.id, text);
  }
  if (wanted.size === 0) return { ok: true, text: raw, changed: false };

  const bom = raw.charCodeAt(0) === 0xfeff ? raw[0] : "";
  const parts = raw.slice(bom.length).split(/(\r\n|\r|\n)/); // text, break, text, break, …, text
  const lines: { text: string; eol: string }[] = [];
  for (let i = 0; i < parts.length; i += 2) lines.push({ text: parts[i], eol: parts[i + 1] ?? "" });
  const eol = lines[0].eol || "\n";
  const out: string[] = [];
  const put = (ls: typeof lines) => ls.forEach((l) => out.push(l.text, l.eol));
  let done = 0;
  for (const [i, block] of before.blocks.entries()) {
    const text = wanted.get(block.id);
    if (text === undefined) continue;
    // body lines [a, b) without the blank ones around them; a headed block starts right after its heading
    let a = block.heading === null ? block.line - 1 : block.line;
    const next = before.blocks[i + 1];
    let b = next ? next.line - 1 : lines.length;
    const end = b;
    while (a < b && isBlank(lines[a].text)) a++;
    while (b > a && isBlank(lines[b - 1].text)) b--;
    const body = text.split("\n").join(eol);
    if (a < b) {
      put(lines.slice(done, a));
      if (text !== "") out.push(body, lines[b - 1].eol);
      done = b;
    } else {
      // an empty block: heading, blank line, text (and a blank line before the next heading)
      put(lines.slice(done, block.line - 1));
      out.push(lines[block.line - 1].text, eol, eol, body, eol, next ? eol : "");
      done = end;
    }
  }
  put(lines.slice(done));
  const text = bom + out.join("");

  // what was asked is what the file now says, block by block; otherwise nothing is accepted
  const after = parsePost(text);
  if (!after.ok) return { ok: false, code: after.code, reason: after.reason };
  const same = after.blocks.length === before.blocks.length && after.blocks.every((x, i) => x.id === before.blocks[i].id && x.heading === before.blocks[i].heading && x.text === (wanted.get(x.id) ?? before.blocks[i].text));
  return same ? { ok: true, text, changed: true } : { ok: false, code: "invalid_text", reason: "the edited text would not read back as it was written" };
}

function tooLarge(): PostParse {
  return { ok: false, code: "too_large", reason: `the post text is larger than ${POST_LIMITS.maxBytes / 1024} KB` };
}

/**
 * Why a `copy` target does not fit this post, or null when it does: the block exists and is not empty; with
 * `offsets`, they fit inside the block text and the text there is the quote (or starts with it, when the selection was
 * longer than the 500 characters a quote keeps — a trailing `…` is ignored); without them, the quote occurs in the block.
 */
export function validateCopyTarget(blocks: readonly PostBlock[], target: ScriptTarget): string | null {
  if (target.kind !== "copy") return `kind ${target.kind} is not a post text target`;
  const block = blocks.find((b) => b.id === target.id);
  if (!block) return `block "${target.id}" does not exist in this post text`;
  if (block.text === "") return `block "${target.id}" is empty`;
  const quote = target.quote ?? "";
  if (!quote) return "kind=copy requires quote";
  const o = target.offsets;
  if (o) {
    if (o.end > block.text.length) return `offsets ${o.start}–${o.end} are outside block "${target.id}" (length ${block.text.length})`;
    const slice = block.text.slice(o.start, o.end);
    const truncated = slice.length > SCRIPT_LIMITS.quote && slice.startsWith(quote.replace(/…$/u, ""));
    if (slice !== quote && !truncated) return `the text at offsets ${o.start}–${o.end} of block "${target.id}" is not the quote`;
    return null;
  }
  return block.text.includes(quote) ? null : `the quote does not occur in block "${target.id}"`;
}
