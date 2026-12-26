#!/usr/bin/env node
/**
 * Generates a synthetic demo project (no real footage) in the same shape an agentic editing pipeline
 * (video-use style) produces:
 *
 *   examples/demo/
 *     raw/cam_a.mp4, raw/cam_b.mp4, raw/broll_city.mp4   synthetic sources (test patterns + tones)
 *     edit/edl.json                                       ranges + broll (output-time placement)
 *     edit/transcripts/cam_a.json, cam_b.json             word-level transcripts with speaker ids
 *     edit/final_demo_v1.mp4                              the "delivered" cut (concat of ranges + broll overlay)
 *     edit/final_demo_v1.script.json                      script sidecar (docs/PROTOCOL.md §8), synthetic content
 *
 * Usage: node examples/make-demo.mjs [--out examples/demo] [--force]
 * Requires ffmpeg + ffprobe on PATH (or FFMPEG / FFPROBE env vars).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, existsSync, rmSync, openSync, readSync, fstatSync, closeSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const outArg = args.includes("--out") ? args[args.indexOf("--out") + 1] : path.join(here, "demo");
const OUT = path.resolve(outArg);
const FORCE = args.includes("--force");
const FFMPEG = process.env.FFMPEG || "ffmpeg";

const final = path.join(OUT, "edit", "final_demo_v1.mp4");
if (existsSync(final) && !FORCE) {
  const hint = existsSync(final.replace(/\.mp4$/, ".script.json")) ? "" : "; it has no script sidecar yet";
  console.log(`demo already exists: ${final} (use --force to regenerate${hint})`);
  process.exit(0);
}
if (FORCE) rmSync(OUT, { recursive: true, force: true });
for (const d of ["raw", "edit/transcripts", "edit/.work"]) mkdirSync(path.join(OUT, d), { recursive: true });

for (const bin of [FFMPEG, process.env.FFPROBE || "ffprobe"]) {
  if (spawnSync(bin, ["-version"], { stdio: "ignore" }).error) {
    console.error(`ffmpeg and ffprobe are required for the demo (not found: ${bin}).\nInstall: brew install ffmpeg  |  apt install ffmpeg`);
    process.exit(1);
  }
}

const ff = (...a) => execFileSync(FFMPEG, ["-hide_banner", "-loglevel", "error", "-y", ...a], { stdio: "inherit" });
const W = 1280, H = 720, FPS = 24;

// ------------------------------------------------------------ sources ----
// cam_a: testsrc2 pattern + 440 Hz; cam_b: smptehd bars + 330 Hz; broll: mandelbrot, silent.
const SRC = {
  cam_a: `testsrc2=size=${W}x${H}:rate=${FPS}`,
  cam_b: `smptehdbars=size=${W}x${H}:rate=${FPS}`,
};
const TONE = { cam_a: 440, cam_b: 330 };
for (const [name, vsrc] of Object.entries(SRC)) {
  ff("-f", "lavfi", "-i", `${vsrc}:duration=40`,
     "-f", "lavfi", "-i", `sine=frequency=${TONE[name]}:sample_rate=48000:duration=40`,
     "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
     path.join(OUT, "raw", `${name}.mp4`));
}
ff("-f", "lavfi", "-i", `mandelbrot=size=${W}x${H}:rate=${FPS}`, "-t", "20",
   "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", path.join(OUT, "raw", "broll_city.mp4"));

// -------------------------------------------------------- transcripts ----
const LINES = {
  cam_a: [
    "Today I want to show you how to review an edit made by an agent",
    "The problem is that the agent cannot see what you see",
    "So every piece of feedback becomes a long paragraph with timestamps",
    "And while you review the agent just waits doing nothing",
    "Let me show you a better way to work together",
  ],
  cam_b: [
    "That sounds useful but how does the agent know what I mean",
    "You click on the frame and draw a box around the problem",
    "The comment is saved with a snapshot and the exact time",
    "The agent starts preparing the fix while you keep watching",
  ],
};
const speaker = { cam_a: "speaker_0", cam_b: "speaker_1" };
const sentenceSpans = {}; // name -> [{start,end}]
for (const [name, lines] of Object.entries(LINES)) {
  const words = [];
  const spans = [];
  let t = 0.6;
  for (const line of lines) {
    const s0 = t;
    const toks = line.split(" ");
    toks.forEach((tok, i) => {
      const d = 0.18 + 0.03 * tok.length;
      const text = i === toks.length - 1 ? `${tok}.` : tok;
      words.push({ text, start: +t.toFixed(3), end: +(t + d).toFixed(3), type: "word", speaker_id: speaker[name] });
      words.push({ text: " ", start: +(t + d).toFixed(3), end: +(t + d + 0.08).toFixed(3), type: "spacing", speaker_id: speaker[name] });
      t += d + 0.08;
    });
    spans.push({ start: +s0.toFixed(3), end: +t.toFixed(3) });
    t += 1.2; // pause between sentences
  }
  sentenceSpans[name] = spans;
  writeFileSync(path.join(OUT, "edit", "transcripts", `${name}.json`),
    JSON.stringify({ language_code: "en", text: lines.join(". ") + ".", words }, null, 1));
}

// ---------------------------------------------------------------- edl ----
const pick = (name, i, beat) => {
  const s = sentenceSpans[name][i];
  return { source: name, start: +(s.start - 0.15).toFixed(3), end: +(s.end + 0.1).toFixed(3), beat,
           caption_words: [s.start, s.end], punch: [] };
};
const ranges = [
  pick("cam_a", 0, "HOOK"),
  pick("cam_a", 1, "PROBLEM"),
  pick("cam_b", 0, "QUESTION"),
  pick("cam_a", 2, "PROBLEM"),
  pick("cam_b", 1, "SOLUTION"),
  pick("cam_b", 2, "SOLUTION"),
  pick("cam_a", 4, "CTA"),
];
ranges[1].punch = [[ranges[1].start + 0.5, ranges[1].start + 2.0]];
let acc = 0;
const outStarts = ranges.map((r) => { const s = acc; acc += r.end - r.start; return s; });
const broll = [{ source: "broll_city", src_start: 2.0, duration: 2.5, start_in_output: +(outStarts[3] + 0.4).toFixed(3) }];
const edl = {
  version: 1,
  sources: { cam_a: "../raw/cam_a.mp4", cam_b: "../raw/cam_b.mp4", broll_city: "../raw/broll_city.mp4" },
  ranges,
  broll,
  emphasis: ["agent", "snapshot"],
  punch_scale: 1.08,
};
writeFileSync(path.join(OUT, "edit", "edl.json"), JSON.stringify(edl, null, 2));

// -------------------------------------------------------------- render ----
const work = path.join(OUT, "edit", ".work");
const segs = ranges.map((r, i) => {
  const seg = path.join(work, `seg_${i}.mp4`);
  ff("-ss", String(r.start), "-i", path.join(OUT, "raw", `${r.source}.mp4`), "-t", String(r.end - r.start),
     "-vf", `scale=${W}:${H},setsar=1`, "-af", "afade=t=in:d=0.03",
     "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-r", String(FPS),
     "-c:a", "aac", "-ar", "48000", seg);
  return seg;
});
const list = path.join(work, "list.txt");
writeFileSync(list, segs.map((s) => `file '${s}'`).join("\n"));
const concat = path.join(work, "concat.mp4");
ff("-f", "concat", "-safe", "0", "-i", list, "-c", "copy", concat);
const b = broll[0];
ff("-i", concat, "-ss", String(b.src_start), "-t", String(b.duration), "-i", path.join(OUT, "raw", "broll_city.mp4"),
   "-filter_complex",
   `[1:v]setpts=PTS-STARTPTS+${b.start_in_output}/TB,scale=${W}:${H}[b];[0:v][b]overlay=enable='between(t,${b.start_in_output},${b.start_in_output + b.duration})':eof_action=pass[v]`,
   "-map", "[v]", "-map", "0:a", "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
   "-c:a", "copy", "-movflags", "+faststart", final);
rmSync(work, { recursive: true, force: true });

// -------------------------------------------------------------- script ----
// A synthetic script sidecar (docs/PROTOCOL.md §8), already resolved to output time like a real producer would.
/** Same algorithm as Frameback's video fingerprint: sha1 of the first and last 64 KB (whole file when smaller). */
function edgeHash(file) {
  const CHUNK = 64 * 1024;
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const hash = createHash("sha1");
    const buf = Buffer.alloc(CHUNK);
    hash.update(buf.subarray(0, readSync(fd, buf, 0, CHUNK, 0)));
    if (size > CHUNK) hash.update(buf.subarray(0, readSync(fd, buf, 0, CHUNK, Math.max(CHUNK, size - CHUNK))));
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}
const r3 = (n) => Math.round(n * 1000) / 1000;
const outRange = (i) => ({ start: r3(outStarts[i]), end: r3(outStarts[i] + (ranges[i].end - ranges[i].start)) });
const merged = (...idx) => {
  const out = [];
  for (const r of idx.map(outRange)) {
    const last = out[out.length - 1];
    if (last && r.start <= last.end + 1e-3) last.end = r.end;
    else out.push({ ...r });
  }
  return out;
};
const said = (name, i) => LINES[name][i] + ".";
const section = (id, title, purpose, rangeList, beats, text, omitted = false) =>
  ({ id, title, purpose, ranges: rangeList, beats, text, omitted });
const punch = ranges[1].punch[0];
const script = {
  schemaVersion: 1,
  kind: "frameback.script",
  scriptId: "frameback-demo",
  version: 1,
  source: "prewritten",
  producer: { name: "make-demo", version: "1" },
  createdAt: new Date().toISOString(),
  video: { file: path.basename(final), duration: r3(acc), hash: edgeHash(final) },
  title: "Reviewing an agent's edit",
  summary: "Show why written feedback stalls an agent and how anchored comments fix it.",
  sections: [
    section("s-hook", "Hook", "Name the situation in one line", merged(0), ["HOOK"], said("cam_a", 0)),
    section("s-problem", "Problem", "The agent cannot see what the reviewer sees", [outRange(1), outRange(3)], ["PROBLEM"],
      `${said("cam_a", 1)}\n${said("cam_a", 2)}`),
    section("s-question", "Question", "Voice the viewer's doubt", merged(2), ["QUESTION"], said("cam_b", 0)),
    section("s-solution", "Solution", "Click, draw, comment: the agent gets the exact moment", merged(4, 5), ["SOLUTION"],
      `${said("cam_b", 1)} ${said("cam_b", 2)}`),
    section("s-wait", "Waiting", "Cut in v1: repeats the problem", [], null, said("cam_a", 3), true),
    section("s-cta", "Call to action", null, merged(6), ["CTA"], said("cam_a", 4)),
  ],
  guidelines: [
    { id: "g-palette", section: null, text: "Two accent colors at most; captions in the bottom third." },
    { id: "g-hook-face", section: "s-hook", text: "Speaker on screen from the first frame." },
  ],
  decisions: [
    { id: "d-001", section: null, text: "Keep the piece under 45 seconds.", status: "active", origin: null, since: 1, supersedes: null },
    { id: "d-002", section: "s-wait", text: "Drop the waiting section: it repeats the problem.", status: "active", origin: null, since: 1, supersedes: null },
    { id: "d-003", section: "s-solution", text: "Show the b-roll while the comment is explained.", status: "proposed", origin: null, since: 1, supersedes: null },
  ],
  animations: [
    { id: "a-lt-1", section: "s-hook", kind: "lower_third", label: "Host", text: "Host · Demo channel", start: 0.4, end: 3.2 },
    { id: "a-punch-1", section: "s-problem", kind: "punch", label: "Punch-in", text: null,
      start: r3(outStarts[1] + (punch[0] - ranges[1].start)), end: r3(outStarts[1] + (punch[1] - ranges[1].start)) },
    { id: "a-broll-1", section: "s-problem", kind: "broll", label: "City b-roll", text: null, start: b.start_in_output, end: r3(b.start_in_output + b.duration) },
    { id: "a-end", section: "s-cta", kind: "end_card", label: "End card", text: "Try it on your next cut", start: r3(acc - 2), end: r3(acc) },
  ],
  directions: [
    { id: "r-1", section: "s-problem", kind: "recording", text: "Medium shot, eyes in the upper third." },
    { id: "r-2", section: "s-solution", kind: "editing", text: "Cut on the click, no transition." },
  ],
  original: {
    createdAt: "2026-01-01T00:00:00.000Z",
    title: "Reviewing an agent's edit (before recording)",
    summary: null,
    sections: [
      section("s-hook", "Hook", "Open with a question", null, null, "How many rounds did your last edit take?"),
      section("s-problem", "Problem", null, null, null, "The agent cannot see what you see."),
      section("s-wait", "Waiting", null, null, null, "And while you review the agent just waits."),
      section("s-solution", "Solution", null, null, null, "Click the frame and draw a box around the problem."),
    ],
    guidelines: [],
    decisions: [{ id: "d-000", section: "s-hook", text: "Open with a title card.", status: "active", origin: null, since: null, supersedes: null }],
    animations: [],
    directions: [{ id: "r-1", section: "s-problem", kind: "recording", text: "Medium shot." }],
  },
};
const scriptFile = final.replace(/\.mp4$/, ".script.json");
writeFileSync(scriptFile, JSON.stringify(script, null, 2) + "\n");
console.log(`demo ready: ${final}  (${acc.toFixed(2)} s, ${ranges.length} ranges, ${broll.length} b-roll, script ${path.basename(scriptFile)})`);
