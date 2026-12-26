/** `frameback script` — print the script frozen for a review, or validate a sidecar (PROTOCOL §8). */
import { promises as fs } from "node:fs";
import path from "node:path";
import { formatTimecode, parseScript, readFrozenScript, type Script } from "../core/index.js";
import type { ReadFrozenScript } from "../core/script-read.js";

const span = (a: number, b?: number | null) => (b != null ? `${formatTimecode(a)}–${formatTimecode(b)}` : formatTimecode(a));
const indent = (text: string, pad: string) => text.split("\n").map((l) => `${pad}${l}`).join("\n");

/** Readable rendering of a script (plain text in, plain text out). */
export function renderScript(script: Script, info?: ReadFrozenScript["info"], warnings: string[] = []): string {
  const out: string[] = [];
  out.push(`# ${script.title}`);
  const meta = [`script ${script.scriptId} v${script.version}`, `source=${script.source}`];
  if (info?.status) meta.push(`status=${info.status}`);
  out.push(meta.join(" · "));
  if (script.summary) out.push(script.summary);
  for (const w of [...(info?.warnings ?? []), ...warnings.filter((w) => !info?.warnings?.includes(w))]) out.push(`warning: ${w}`);
  if (info?.status === "stale") out.push("warning: this script does not match the video under review (hash or duration differ)");
  const scoped = (section?: string | null) => (section ? ` [§${section}]` : " [global]");
  out.push("", "## Sections");
  if (!script.sections.length) out.push("(none)");
  for (const s of script.sections) {
    const ranges = s.omitted ? "omitted" : (s.ranges ?? []).length ? (s.ranges ?? []).map((r) => span(r.start, r.end)).join(", ") : "not placed";
    out.push(`§${s.id}  ${s.title}  (${ranges})`);
    if (s.purpose) out.push(`  purpose: ${s.purpose}`);
    if (s.text) out.push(indent(s.text, "  "));
  }
  const section = <T extends { id: string; section?: string | null; text?: string | null }>(title: string, items: T[], line: (i: T) => string) => {
    if (!items.length) return;
    out.push("", `## ${title}`);
    for (const i of items) out.push(`${i.id}${scoped(i.section)} ${line(i)}`);
  };
  section("Guidelines", script.guidelines, (g) => g.text);
  section("Decisions", script.decisions, (d) => `${d.status}${d.supersedes ? ` (supersedes ${d.supersedes})` : ""}: ${d.text}`);
  section("Animations", script.animations, (a) => `${a.kind} ${span(a.start, a.end)} ${a.label}${a.text ? ` — ${a.text}` : ""}`);
  section("Directions", script.directions, (d) => `${d.kind}: ${d.text}`);
  if (script.original) out.push("", "(an original pre-recording script is embedded; use --json to read it)");
  return out.join("\n");
}

/** `frameback script <reviewDir> [--json]` */
export async function printFrozenScript(reviewDir: string, json: boolean): Promise<string> {
  const frozen = await readFrozenScript(reviewDir);
  if (!frozen) {
    throw new Error(
      `no script is frozen for this review (${path.join(reviewDir, "script.json")} is missing); put <stem>.script.json next to the video and run \`frameback open <video> --script <file>\``,
    );
  }
  if (json) return JSON.stringify({ script: frozen.script, status: frozen.info?.status ?? null, warnings: frozen.info?.warnings ?? frozen.warnings, source: frozen.info ?? null }, null, 2);
  return renderScript(frozen.script, frozen.info, frozen.warnings);
}

export interface CheckResult {
  ok: boolean;
  text: string;
}

/** `frameback script --check <file>`: validate a sidecar with the same parser that freezes it. */
export async function checkScriptFile(file: string): Promise<CheckResult> {
  const abs = path.resolve(file);
  let raw: Buffer;
  try {
    raw = await fs.readFile(abs);
  } catch (e) {
    return { ok: false, text: `${file}: cannot read file (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})` };
  }
  const r = parseScript(new Uint8Array(raw));
  const warnings = r.warnings.map((w) => `warning: ${w}`);
  if (!r.ok) return { ok: false, text: [`${file}: INVALID`, ...r.errors.map((e) => `error: ${e}`), ...warnings].join("\n") };
  const s = r.script;
  const summary = `${file}: ok · script ${s.scriptId} v${s.version} · ${s.sections.length} section(s), ${s.decisions.length} decision(s), ${s.animations.length} animation(s)`;
  return { ok: true, text: [summary, ...warnings].join("\n") };
}
