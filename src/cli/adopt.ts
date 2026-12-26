/**
 * `frameback adopt` (EP-006 N10/N11): `<dir>` prints the plan (dry-run, never writes); `--apply <planHash>` runs that
 * exact plan with a durable log; `--undo [log]` reverts it; `--resume [log]` finishes a crashed / stopped one;
 * `--status` lists the logs. The safety design lives in core/adopt-apply.ts.
 */
import path from "node:path";
import { planAdopt, type AdoptPlanX } from "../core/adopt.js";
import { terminalSafe } from "../core/export.js";
import {
  AdoptError,
  applyAdopt,
  listAdoptLogs,
  logIdOf,
  projectOfLog,
  resumeAdopt,
  undoAdopt,
  type AdoptResult,
  type CrashHook,
} from "../core/adopt-apply.js";

export function formatAdoptPlan(plan: AdoptPlanX): string {
  const L: string[] = [];
  const s = plan.summary;
  L.push(`adopt plan for ${plan.path}`);
  L.push(`status: ${plan.status}   planHash: ${plan.planHash}`);
  L.push(`${s.mkdirs} folder(s) to create · ${s.moves} move(s) · ${s.rewrites} review.json rewrite(s) · manifest: ${s.manifest ? "create proyecto.json" : "none"} · ${s.held} base(s) held · ${s.conflicts} conflict(s) · ${s.untouched} untouched`);
  const mkdirs = plan.ops.filter((o) => o.op === "mkdir");
  if (mkdirs.length) {
    L.push("", "CREATE");
    for (const o of mkdirs) L.push(`  mkdir  ${o.to}/`);
  }
  const moves = plan.ops.filter((o) => o.op === "move");
  const byGroup = new Map<string, typeof moves>();
  for (const o of moves) (byGroup.get(o.group) ?? byGroup.set(o.group, []).get(o.group)!).push(o);
  if (moves.length) {
    L.push("", "MOVE (never renamed; each unit travels with its sidecars and review/)");
    for (const [g, list] of byGroup) {
      L.push(`  ${g}`);
      for (const o of list) L.push(`    ${o.role.padEnd(7)} ${o.from}  ->  ${o.to}`);
    }
  }
  const rw = plan.ops.filter((o) => o.op === "rewrite-review");
  if (rw.length) {
    L.push("", "REWRITE review.json (relative paths; a .bak copy is kept)");
    for (const o of rw) {
      L.push(`  ${o.to}`);
      for (const e of o.edits ?? []) L.push(`    ${e.field}: ${e.from}  ->  ${e.to}`);
    }
  }
  const mf = plan.ops.find((o) => o.op === "write-manifest");
  if (mf) L.push("", `WRITE ${mf.to}`, ...JSON.stringify(mf.content, null, 2).split("\n").map((l) => `  ${l}`));
  if (plan.conflicts.length) {
    L.push("", "CONFLICTS (blocking: these are not moved)");
    for (const c of plan.conflicts) L.push(`  [${c.code}] ${c.path}${c.to ? `  ->  ${c.to}` : ""}: ${c.reason}`);
  }
  if (plan.untouched.length) {
    L.push("", "UNTOUCHED (left as is, decide by hand)");
    for (const u of plan.untouched) L.push(`  ${u.path}: ${u.reason}`);
  }
  if (plan.warnings.length) {
    L.push("", "WARNINGS");
    for (const w of plan.warnings) L.push(`  [${w.code}] ${w.path}: ${w.message}`);
  }
  L.push("", "Nothing was written.");
  if (plan.status === "ready" || plan.status === "partial")
    L.push(`Apply exactly this plan with: frameback adopt <dir> --apply ${plan.planHash}${plan.status === "partial" ? " --only-clean" : ""}`);
  return L.join("\n");
}

export interface AdoptCliOptions {
  json?: boolean;
  apply?: string | boolean;
  planHash?: string;
  onlyClean?: boolean;
  includeFinalNamed?: boolean;
  undo?: string | boolean;
  resume?: string | boolean;
  status?: boolean;
  quietSeconds?: number;
}

/**
 * Test seam (never set in normal use): `FRAMEBACK_TEST_ADOPT_CRASH=<apply|undo>:<opIndex>:<before|mid|after>` kills
 * this process with SIGKILL at that point, to prove a real crash is resumable and undoable.
 */
function crashFromEnv(): CrashHook | undefined {
  const spec = process.env.FRAMEBACK_TEST_ADOPT_CRASH;
  const m = spec ? /^(apply|undo):(\d+):(before|mid|after)$/.exec(spec) : null;
  if (!m) return undefined;
  return (phase, i, point) => {
    if (phase === m[1] && i === Number(m[2]) && point === m[3]) process.kill(process.pid, "SIGKILL");
  };
}

function formatResult(verb: string, r: AdoptResult): string {
  const L = [`${verb}: ${r.applied}/${r.ops} op(s) · state: ${r.state}`, `log: ${r.log}`];
  for (const n of r.notes) L.push(`note: ${n}`);
  if (r.state === "complete") L.push(`undo with: frameback adopt <dir> --undo ${path.basename(r.log)}`);
  return L.join("\n");
}

/** `--undo` / `--resume` take a log id, a project-relative log path, or a path to the log (which also names the project) */
async function resolveLog(dir: string | undefined, log: string | boolean | undefined, want: "undo" | "resume"): Promise<{ dir: string; log: string }> {
  if (typeof log === "string" && (path.isAbsolute(log) || (!dir && log.includes("/")))) {
    const absLog = path.resolve(log);
    return { dir: projectOfLog(absLog), log: logIdOf(absLog) };
  }
  if (!dir) throw new AdoptError("invalid_log", `--${want} needs <dir> or the path to a log`);
  if (typeof log === "string") return { dir, log: logIdOf(log) };
  const logs = await listAdoptLogs(dir);
  const pick = want === "resume" ? logs.filter((l) => l.state !== "complete" && l.state !== "undone").at(-1) : logs.filter((l) => l.state !== "undone").at(-1);
  if (!pick) throw new AdoptError("invalid_log", want === "resume" ? "no unfinished adopt to resume in this project" : "no adopt to undo in this project");
  return { dir, log: pick.id };
}

function formatError(e: AdoptError): string {
  const L = [`${e.message} [${e.code}]`];
  for (const d of e.details.slice(0, 50)) L.push(`  - ${d}`);
  if (e.details.length > 50) L.push(`  … ${e.details.length - 50} more`);
  if (e.log) L.push(`log: ${e.log}`);
  return L.join("\n");
}

export async function adoptCommand(dir: string | undefined, o: AdoptCliOptions): Promise<void> {
  const modes = [o.apply !== undefined || o.planHash !== undefined, o.undo !== undefined, o.resume !== undefined, !!o.status].filter(Boolean).length;
  if (modes > 1) throw new Error("use only one of --apply, --undo, --resume, --status");
  const quietMs = o.quietSeconds === undefined ? undefined : o.quietSeconds * 1000;
  const crash = crashFromEnv();
  const print = (verb: string, r: AdoptResult) => console.log(terminalSafe(o.json ? JSON.stringify(r, null, 2) : formatResult(verb, r)));
  try {
    if (o.undo !== undefined) {
      const t = await resolveLog(dir, o.undo, "undo");
      return print("undone", await undoAdopt(t.dir, t.log, { quietMs, crash }));
    }
    if (o.resume !== undefined) {
      const t = await resolveLog(dir, o.resume, "resume");
      return print("resumed", await resumeAdopt(t.dir, t.log, { quietMs, crash }));
    }
    if (!dir) throw new Error("missing <dir>");
    if (o.status) {
      const logs = await listAdoptLogs(dir);
      console.log(terminalSafe(o.json ? JSON.stringify(logs, null, 2) : logs.length ? logs.map((l) => `${l.log}  ${l.state}  ${l.ops} op(s)  ${l.createdAt}`).join("\n") : "no adopt logs"));
      return;
    }
    if (o.apply !== undefined || o.planHash !== undefined) {
      const hash = typeof o.apply === "string" ? o.apply : o.planHash;
      if (!hash) {
        const plan = await planAdopt(dir, { includeFinalNamed: o.includeFinalNamed });
        throw new AdoptError("no_hash", "--apply needs the planHash of the plan you reviewed: run `frameback adopt <dir>` first", [`current planHash: ${plan.planHash} (status: ${plan.status})`]);
      }
      return print("applied", await applyAdopt(dir, { planHash: hash, onlyClean: o.onlyClean, includeFinalNamed: o.includeFinalNamed, quietMs, crash }));
    }
    const plan = await planAdopt(dir, { includeFinalNamed: o.includeFinalNamed });
    console.log(terminalSafe(o.json ? JSON.stringify(plan, null, 2) : formatAdoptPlan(plan))); // file names are project data
  } catch (e) {
    if (!(e instanceof AdoptError)) throw e;
    if (o.json) console.log(terminalSafe(JSON.stringify({ error: e.message, code: e.code, details: e.details, log: e.log ?? null }, null, 2)));
    else console.error(terminalSafe(`frameback: ${formatError(e)}`));
    process.exitCode = e.code === "plan_stale" ? 3 : 2;
  }
}
