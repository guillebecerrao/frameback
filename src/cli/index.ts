/** Frameback CLI (`frameback …`). Human-friendly errors, `--json` on read commands, NDJSON `watch` for agents. */
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command, InvalidArgumentError } from "commander";
import { ZodError } from "zod";
import {
  optionValues,
  readOptionsState,
  readVolumesState,
  volumeValues,
  AGENT_STATUSES,
  AgentStatus,
  HumanStatus,
  ProposalInput,
  SCRIPT_TARGET_KINDS,
  SCRIPT_TEXT_FIELDS,
  DEFAULT_PORT,
  StoreError,
  VERSION,
  agentReply,
  attachmentRoot,
  carryComments,
  countComments,
  edlToTimeline,
  fromReview,
  givenOf,
  hasNewMessage,
  isReplyToAgent,
  noteDelivered,
  uncoveredMessages,
  isStale,
  exportReview,
  lastSeq,
  listComments,
  withSourceTimes,
  probeVideo,
  readComment,
  readReview,
  renderComment,
  terminalSafe,
  resolveReviewDir,
  resolveTimeline,
  reviewExists,
  returnReview,
  setReviewState,
  updateCommentAgent,
  type Comment,
  type Timeline,
} from "../core/index.js";
import { parseAssetName } from "../core/project.js";
import { InvalidVideoError, VideoChangedError, packageRoot, prepareReview } from "../server/index.js";
import { formatCommentRow } from "./format.js";
import { adoptCommand, type AdoptCliOptions } from "./adopt.js";
import { openCommand } from "./open.js";
import { serveCommand } from "./serve.js";
import { installService, printStatus, systemEnv, uninstallService, validatePort } from "./service.js";
import { formatDevices, pairCommand } from "./devices.js";
import { DEFAULT_DEVICE_TTL_DAYS, DeviceStore, MAX_DEVICE_TTL_DAYS, parseDeviceTtlDays } from "../server/devices.js";
import { connectCommand, disconnectCommand, exactArgs, listCommand } from "./publish.js";
import { ConnectionStore } from "../server/publish/connections.js";
import { checkScriptFile, printFrozenScript } from "./script.js";
import { MAX_SHARE_TTL_HOURS, parseShareTtl } from "../server/share.js";
import { DEFAULT_MAX_UPLOAD_GB, MAX_UPLOAD_GB_CAP, parseMaxUploadGb } from "../server/uploads.js";
import { humanViewNotice, parseActors, parseCursorName, parseEventType, watchReview } from "./watch.js";

// ----------------------------------------------------------------- helpers ----

function describeError(e: unknown): string {
  if (e instanceof ZodError) return e.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
  if (e instanceof StoreError || e instanceof InvalidVideoError || e instanceof VideoChangedError) return e.message;
  const err = e as NodeJS.ErrnoException;
  if (err?.code === "ENOENT") return `file not found: ${err.path ?? ""}`.trim();
  return err instanceof Error ? err.message : String(e);
}

/** Wrap a command action: no stack traces, exit code 1 on failure. */
function action<A extends unknown[]>(fn: (...args: A) => Promise<void>): (...args: A) => Promise<void> {
  return async (...args) => {
    try {
      await fn(...args);
    } catch (e) {
      console.error(terminalSafe(`frameback: ${describeError(e)}`)); // an error may quote a project file
      process.exitCode = 1;
    }
  };
}

async function existingReviewDir(target: string): Promise<string> {
  const dir = await resolveReviewDir(target);
  if (!(await reviewExists(dir))) {
    throw new Error(`no review found at ${dir} (create it with: frameback open <video>)`);
  }
  return dir;
}

/** stdout of every command: control characters of reviewer text are made visible (BL-063, `terminalSafe`). */
const out = (text: string) => console.log(terminalSafe(text));
const printJson = (value: unknown) => out(JSON.stringify(value, null, 2));

function shareArg(value: string): "tailscale" {
  if (value !== "tailscale") throw new InvalidArgumentError("use `--share` (all private networks) or `--share tailscale`");
  return value;
}

function ttlArg(value: string): number {
  try {
    return parseShareTtl(value);
  } catch (e) {
    throw new InvalidArgumentError((e as Error).message);
  }
}

function daysArg(value: string): number {
  try {
    return parseDeviceTtlDays(value);
  } catch (e) {
    throw new InvalidArgumentError((e as Error).message);
  }
}

function networkArg(value: string): "lan" | "tailscale" {
  if (value !== "lan" && value !== "tailscale") throw new InvalidArgumentError("use `tailscale` or `lan`");
  return value;
}

function serviceShareArg(value: string): "tailscale" | "lan" {
  if (value !== "tailscale" && value !== "lan") throw new InvalidArgumentError("use `tailscale` or `lan`");
  return value;
}

function servicePortArg(value: string): number {
  try {
    return validatePort(Number(value));
  } catch (e) {
    throw new InvalidArgumentError((e as Error).message);
  }
}

function intArg(name: string) {
  return (value: string): number => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0) throw new InvalidArgumentError(`${name} must be a non-negative integer`);
    return n;
  };
}

/** `7`, `c-7` and `c-0007` all mean the same comment; anything else is rejected before it reaches the store. */
function commentIdArg(value: string): string {
  const m = /^(?:c-)?(\d{1,})$/.exec(value.trim());
  if (!m) throw new Error(`invalid comment id '${value}' (expected e.g. c-0007 or 7)`);
  return `c-${m[1].padStart(4, "0")}`;
}

/**
 * Comments with a snapshot get its absolute path, so JSON consumers need not know the review dir layout. Comments with
 * attachments (BL-089) get `attachmentsRoot`: the absolute folder their `path`s (and `about.path`) are relative to.
 */
function withSnapshotPath<C extends Comment>(c: C, dir: string, root?: string | null): C & { snapshotPath: string | null; attachmentsRoot?: string } {
  const hasFiles = c.thread.some((m) => m.attachments?.length || m.about);
  return { ...c, snapshotPath: c.snapshot ? fromReview(dir, c.snapshot) : null, ...(hasFiles && root ? { attachmentsRoot: root } : {}) };
}

/** The attachment root for JSON output, or null when it cannot be resolved (video gone). */
async function rootOrNull(dir: string): Promise<string | null> {
  return attachmentRoot(dir).catch(() => null);
}

function maxUploadArg(value: string): number {
  try {
    return parseMaxUploadGb(value);
  } catch (e) {
    throw new InvalidArgumentError((e as Error).message);
  }
}

function agentStatusArg(value: string): AgentStatus {
  const parsed = AgentStatus.safeParse(value);
  if (!parsed.success) throw new InvalidArgumentError(`expected one of: ${AGENT_STATUSES.join(", ")}`);
  return parsed.data;
}

// -------------------------------------------------------------------- program ----

const program = new Command();
program
  .name("frameback")
  .description("Local review tool for agentic video editing: anchor comments to frames, regions, ranges and timeline entities.")
  .version(VERSION)
  .showHelpAfterError();

program
  .command("open")
  .argument("<video>", "video file to review, or a cover/thumb image (`<piece>_cover-9x16_b_v02.jpg`) or post text (`<piece>_post_v01.md`): its asset review opens with every variant of that version")
  .description("start the review UI for a video (or attach to a running Frameback server); a live version folder (…_vNN.round) only attaches, to a server started with --live-trial")
  .option("--port <n>", "preferred port; the next 10 are tried if it is taken", intArg("port"), DEFAULT_PORT)
  .option("--no-open", "do not open a browser")
  .option("--edl <path>", "edl.json to build the timeline from")
  .option("--timeline <path>", "Frameback timeline sidecar")
  .option("--script <path>", "script sidecar to show next to the video (default: <video>.script.json); re-freezes an existing review's script")
  .option("--no-script", "do not look for or freeze a script")
  .option("--no-carry", "do not carry comments over from the previous _vN version")
  .option("--force", "keep reviewing a video that changed after it was opened (re-adopts the file as it is now)")
  .option("--dev", "API only; the Vite dev server serves the UI")
  .option("--webhook <url>", "POST human events (review.submitted, thread.message) to this URL; secret via FRAMEBACK_WEBHOOK_SECRET")
  .option("--share [network]", "let another computer review with a private link: all private networks (Tailscale + home/office wifi), or `tailscale` for Tailscale only", shareArg)
  .option("--share-ttl <hours>", `hours the share link stays valid (default 12, max ${MAX_SHARE_TTL_HOURS})`, ttlArg)
  .option("--no-reviewer-link", "with --share, print only YOUR link (hide the optional reviewer link for someone else)")
  .option("--max-upload-gb <gb>", `largest file accepted by uploads to a project's raw/ (default ${DEFAULT_MAX_UPLOAD_GB}, max ${MAX_UPLOAD_GB_CAP})`, maxUploadArg)
  .action(
    action((video: string, o) => {
      if (o.shareTtl !== undefined && !o.share) throw new Error("--share-ttl needs --share");
      if (o.reviewerLink === false && !o.share) throw new Error("--no-reviewer-link needs --share");
      return openCommand(video, { ...o, script: typeof o.script === "string" ? o.script : undefined, noScript: o.script === false, share: o.share === true ? "lan" : o.share });
    }),
  );

program
  .command("serve")
  .description("start Frameback without a video, over a projects root (projects index at /api/projects)")
  .option("--root <dir>", "folder that holds the projects (default: FRAMEBACK_ROOT)")
  .option("--port <n>", "preferred port; the next 10 are tried if it is taken", intArg("port"), DEFAULT_PORT)
  .option("--no-open", "do not open a browser")
  .option("--dev", "API only; the Vite dev server serves the UI")
  .option("--share [network]", "reach the projects root from your other devices: prints YOUR link (all private networks, or `tailscale` only)", shareArg)
  .option("--share-ttl <hours>", `hours YOUR link stays valid (default 12, max ${MAX_SHARE_TTL_HOURS})`, ttlArg)
  .option("--max-upload-gb <gb>", `largest file accepted by uploads to a project's raw/ (default ${DEFAULT_MAX_UPLOAD_GB}, max ${MAX_UPLOAD_GB_CAP})`, maxUploadArg)
  .option("--live-trial", "trial (BL-167): compose a live version from <folder>/manifest.json on this Mac and stream it to your devices at /live?dir=<folder>")
  .action(
    action((o) => {
      if (o.shareTtl !== undefined && !o.share) throw new Error("--share-ttl needs --share");
      return serveCommand({ ...o, share: o.share === true ? "lan" : o.share });
    }),
  );

const service = program.command("service").description("run Frameback as a service of your user (starts at login, restarts if it stops); optional, nothing is installed unless you run `install`");

service
  .command("install")
  .description("register `frameback serve` as a per-user service (macOS launchd, Linux systemd --user) and start it; running it again updates it")
  .requiredOption("--root <dir>", "folder that holds the projects")
  .option("--share <network>", "reach it from your other devices: `tailscale` (retries until Tailscale is up) or `lan` (all private networks)", serviceShareArg)
  .option("--port <n>", `preferred port (default ${DEFAULT_PORT}); the next 10 are tried if it is taken`, servicePortArg)
  .option("--live-trial", "the service composes live versions (as `serve --live-trial`); installing again without it turns it off")
  .action(action(async (o: { root: string; share?: "tailscale" | "lan"; port?: number; liveTrial?: boolean }) => installService(o, await systemEnv())));

service
  .command("status")
  .description("is the service installed and running, on which port and root, and where its logs are")
  .action(action(async () => printStatus(await systemEnv())));

service
  .command("uninstall")
  .description("stop the service and remove its file; paired devices, projects and logs are not touched")
  .action(action(async () => uninstallService(await systemEnv())));

const devices = program.command("devices").description("your paired devices (phone, other computers): they open Frameback as you without a new link, also after restarts");

devices
  .command("pair")
  .description("print a one-time pairing link (10 min, single use) for one of your devices; on stderr only")
  .option("--name <name>", "name to show in `devices list` (default: from the device, e.g. iPhone)")
  .option("--days <n>", `days the device stays paired (default: FRAMEBACK_DEVICE_TTL_DAYS or ${DEFAULT_DEVICE_TTL_DAYS}, max ${MAX_DEVICE_TTL_DAYS})`, daysArg)
  .option("--port <n>", "port of the Frameback server the link opens (default: the running --share server from 4747, else 4747)", intArg("port"))
  .option("--network <network>", "address to put in the link: `tailscale` (default when running) or `lan`", networkArg)
  .action(
    action((o: { name?: string; days?: number; port?: number; network?: "lan" | "tailscale" }) =>
      pairCommand({ name: o.name, days: o.days ?? parseDeviceTtlDays(process.env.FRAMEBACK_DEVICE_TTL_DAYS), port: o.port, network: o.network }, { store: new DeviceStore() }),
    ),
  );

devices
  .command("list")
  .description("list paired devices (id, name, paired, last seen, expires)")
  .option("--json", "print the list as JSON")
  .action(
    action(async (o: { json?: boolean }) => {
      const list = await new DeviceStore().list();
      if (o.json) return printJson(list);
      for (const line of formatDevices(list)) out(line);
    }),
  );

devices
  .command("revoke")
  .argument("[id]", "device id from `devices list`")
  .option("--all", "remove every paired device (and unused pairing links)")
  .description("remove a paired device; it gets 401 on its next request (no restart)")
  .action(
    action(async (id: string | undefined, o: { all?: boolean }) => {
      const store = new DeviceStore();
      if (o.all) {
        if (id) throw new Error("use either an id or --all");
        const n = await store.revokeAll();
        return out(`Removed ${n} device(s). Unused pairing links no longer work.`);
      }
      if (!id) throw new Error("give a device id (see frameback devices list) or --all");
      if (!(await store.revoke(id))) throw new Error(`no paired device '${id}' (see frameback devices list)`);
      out(`Removed ${id}. It needs a new pairing link to come back.`);
    }),
  );

const finalCmd = program.command("final").description("finals of a project (BL-164: the full-quality render of an approved draft)");
finalCmd
  .command("deliver")
  .argument("<file>", "the full-quality render: a newer version whose timeline sidecar names the approved draft (or live version folder) in renderOf")
  .description("check it against the approved draft or live version (same montage, as long, larger) and open it for review; the owner approves it as final")
  .option("--json", "print the result as JSON")
  .action(
    action(async (file: string, o: { json?: boolean }) => {
      const { deliverFullRenderAt, FinalError } = await import("../server/finals.js");
      try {
        const res = await deliverFullRenderAt(path.resolve(file));
        if (o.json) return printJson(res);
        out(`checked: ${res.file} (the full-quality render of ${res.draft}) is open for review (${res.review}); the owner approves it as final from there`);
      } catch (e) {
        throw e instanceof FinalError ? new Error(`${e.code}: ${e.message}`) : e;
      }
    }),
  );

const publish = program.command("publish").description("optional: the connections Frameback may publish approved finals with (publishing itself is done by you, in the app)");
const publishDeps = () => ({ store: new ConnectionStore(), out });
// anything unexpected reaches exactArgs, which refuses it without repeating it (commander would): it may be a key
const quiet = (c: Command) => c.allowUnknownOption().allowExcessArguments();

quiet(publish).helpCommand(true).action(
  action(async (_o: unknown, cmd: Command) => {
    if (cmd.args.length) exactArgs(cmd.args, 0, "connect | list | disconnect");
    cmd.help();
  }),
);

quiet(publish.command("connect"))
  .argument("<provider>", "publishing provider")
  .description("save a named connection; its key is asked for without showing it, or read from stdin (never an argument)")
  .option("--name <connection>", "name of the connection, e.g. my-brand (required)")
  .option("--replace", "change the key of an existing connection; the projects that use it choose it again")
  .action(action((_provider: string, o: { name?: string; replace?: boolean }, cmd: Command) => connectCommand(cmd.args, o, publishDeps())));

quiet(publish.command("list"))
  .description("list the connections (never their keys)")
  .option("--json", "print the list as JSON")
  .action(
    action(async (o: { json?: boolean }, cmd: Command) => {
      exactArgs(cmd.args, 0, "list [--json]");
      await listCommand(o, publishDeps());
    }),
  );

quiet(publish.command("disconnect"))
  .argument("<connection>", "name from `publish list`")
  .description("remove a connection and its key from this computer")
  .action(
    action(async (name: string, _o: unknown, cmd: Command) => {
      exactArgs(cmd.args, 1, "disconnect <connection>");
      await disconnectCommand(name, publishDeps());
    }),
  );

program
  .command("watch")
  .argument("<target>", "video file or review dir (may not exist yet)")
  .description("stream review events: NDJSON for agents (--json) or one readable line each (--text)")
  .option("--since <seq>", "replay events after this sequence number (overrides the saved cursor; --exit-on then only counts new events)", intArg("since"))
  .option("--tail", "start at the end of the log instead of replaying (overrides the saved cursor)")
  .option("--cursor <name>", "name of the saved cursor (default: watch); a restart without --since/--tail resumes after the last delivered event; use --since 0 to start over", parseCursorName)
  .option("--json", "one Event JSON per line (default when stdout is not a terminal)")
  .option("--text", "one human-readable line per event (default on a terminal)")
  .option("--exit-on <type>", "exit 0 right after printing the first NEW event of this type, e.g. review.submitted (replayed history does not count)")
  .option("--actor <list>", "only events written by these actors (comma separated: human,agent,system); use human,system to skip your own echoes")
  .action(
    action(async (target: string, o: { since?: number; tail?: boolean; cursor?: string; json?: boolean; text?: boolean; exitOn?: string; actor?: string }) => {
      if (o.json && o.text) throw new Error("use either --json or --text");
      const exitOn = o.exitOn ? parseEventType(o.exitOn) : undefined;
      const format = o.json ? "json" : o.text ? "text" : process.stdout.isTTY ? "text" : "json";
      const notice = humanViewNotice(Boolean(process.stdout.isTTY), Boolean(o.json));
      if (notice) console.error(`frameback: ${notice}`);
      const controller = new AbortController();
      for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => controller.abort());
      process.stdout.on("error", (e: NodeJS.ErrnoException) => {
        if (e.code === "EPIPE") controller.abort();
      });
      await watchReview({
        target,
        since: o.since,
        tail: o.tail,
        cursor: o.cursor,
        format,
        exitOn,
        actors: o.actor ? parseActors(o.actor) : undefined,
        signal: controller.signal,
        write: (line) => new Promise<void>((resolve) => process.stdout.write(`${terminalSafe(line)}\n`, () => resolve())),
        log: (message) => console.error(`frameback: ${message}`),
      });
    }),
  );

program
  .command("list")
  .argument("<target>", "video file or review dir")
  .description("list a review's comments (deleted ones are left out unless --all)")
  .option("--agent-status <list>", "only these agent statuses (comma separated), e.g. pending,needs_info")
  .option("--human-status <list>", "only these human statuses (comma separated): open,verified,reopened,resolved_by_human,deleted")
  .option("--needs-work", "only comments the agent still has to act on: pending/acknowledged/in_progress/needs_info, stale, reopened or with a new message of the reviewer; a message the agent opened only when the reviewer replied")
  .option("--stale", "only comments the reviewer edited after the agent acted")
  .option("--all", "include deleted comments")
  .option("--json", "print { lastSeq, review, comments, deleted }; resume with `watch --since <lastSeq>`")
  .action(
    action(async (target: string, o: { agentStatus?: string; humanStatus?: string; needsWork?: boolean; stale?: boolean; all?: boolean; json?: boolean }) => {
      const dir = await existingReviewDir(target);
      const wanted = o.agentStatus?.split(",").map((s) => agentStatusArg(s.trim()));
      const wantedHuman = o.humanStatus?.split(",").map((s) => HumanStatus.parse(s.trim()));
      const [review, seq] = [await readReview(dir), await lastSeq(dir)];
      const everything = await withSourceTimes(dir, await listComments(dir, { includeDeleted: true }));
      const open = ["pending", "acknowledged", "in_progress", "needs_info"];
      const keep = (c: Comment) =>
        (!wanted || wanted.includes(c.agent.status)) &&
        (!wantedHuman || wantedHuman.includes(c.human.status)) &&
        (!o.stale || isStale(c)) &&
        (!o.needsWork || (c.openedBy === "agent" ? isReplyToAgent(c) : c.human.status !== "deleted" && (open.includes(c.agent.status) || isStale(c) || hasNewMessage(c) || c.human.status === "reopened")));
      const showDeleted = o.all || wantedHuman?.includes("deleted");
      const live = everything.filter((c) => c.human.status !== "deleted");
      const deleted = everything.filter((c) => c.human.status === "deleted");
      const comments = (showDeleted ? everything : live).filter(keep);
      const options = optionValues(await readOptionsState(dir)); // BL-170: the checkboxes of a live version
      const volumes = volumeValues(await readVolumesState(dir)); // BL-176: and the volume of its tracks
      if (o.json) {
        await noteDelivered(dir, comments.map(givenOf));
        // `deleted` is listed (compact) so a resumed agent can undo work it staged for a comment deleted since
        return printJson({
          lastSeq: seq,
          review,
          ...(options ? { options } : {}),
          ...(volumes ? { volumes } : {}),
          comments: await (async () => { const root = await rootOrNull(dir); return comments.map((c) => withSnapshotPath(c, dir, root)); })(),
          deleted: showDeleted ? undefined : deleted.map((c) => ({ id: c.id, body: c.body, time: c.anchor.time, agentStatus: c.agent.status })),
        });
      }
      out(`${review.id} · ${review.state} · round ${review.round} · ${comments.length} comment(s)${!showDeleted && deleted.length ? ` · ${deleted.length} deleted (use --all)` : ""} · lastSeq ${seq}`);
      if (options) out(`options: ${Object.entries(options).map(([id, on]) => `${id}=${on ? "on" : "off"}`).join(" ")}`);
      if (volumes) out(`volumes: ${Object.entries(volumes).map(([id, db]) => `${id}=${db}dB`).join(" ")}`);
      for (const c of comments) out(formatCommentRow(c, dir));
    }),
  );

program
  .command("show")
  .argument("<target>", "video file or review dir")
  .argument("<commentId>", "e.g. c-0007 or 7")
  .description("show one comment in full")
  .option("--json", "print the comment JSON")
  .action(
    action(async (target: string, id: string, o: { json?: boolean }) => {
      const dir = await existingReviewDir(target);
      const [comment] = await withSourceTimes(dir, [await readComment(dir, commentIdArg(id))]);
      await noteDelivered(dir, [givenOf(comment)]);
      const options = optionValues(await readOptionsState(dir));
      const volumes = volumeValues(await readVolumesState(dir));
      if (o.json) return printJson({ ...withSnapshotPath(comment, dir, await rootOrNull(dir)), ...(options ? { options } : {}), ...(volumes ? { volumes } : {}) });
      out((await renderComment(dir, comment)).join("\n"));
      if (options) out(`options of this version: ${Object.entries(options).map(([id, on]) => `${id}=${on ? "on" : "off"}`).join(" ")}`);
      if (volumes) out(`volumes of this version: ${Object.entries(volumes).map(([id, db]) => `${id}=${db}dB`).join(" ")}`);
    }),
  );

/** `--propose-target kind:id[:field]`, e.g. `text:s-hook:text`, `section:s-hook`, `animation:a-lt-1`. */
function proposalTargetArg(value: string): ProposalInput["target"] {
  const [kind, id, field, ...rest] = value.split(":");
  if (!kind || !id || rest.length || !(SCRIPT_TARGET_KINDS as readonly string[]).includes(kind)) {
    throw new InvalidArgumentError(`expected kind:id[:field] with kind one of ${SCRIPT_TARGET_KINDS.join(", ")} (e.g. text:s-hook:text)`);
  }
  if (field && !(SCRIPT_TEXT_FIELDS as readonly string[]).includes(field)) throw new InvalidArgumentError(`field must be one of ${SCRIPT_TEXT_FIELDS.join(", ")}`);
  return { kind: kind as ProposalInput["target"]["kind"], id, ...(field ? { field: field as ProposalInput["target"]["field"] } : {}) };
}

/** The proposal of `frameback update`: from --proposal-file (JSON, "-" = stdin) or the --propose-* flags. */
async function proposalFromOptions(o: { proposalFile?: string; proposeTarget?: ProposalInput["target"]; proposeBefore?: string; proposeAfter?: string; clearProposal?: boolean }): Promise<ProposalInput | null | undefined> {
  const flags = o.proposeTarget !== undefined || o.proposeBefore !== undefined || o.proposeAfter !== undefined;
  if ([o.proposalFile !== undefined, flags, !!o.clearProposal].filter(Boolean).length > 1) {
    throw new Error("use only one of --proposal-file, --propose-target/--propose-before/--propose-after, --clear-proposal");
  }
  if (o.clearProposal) return null;
  if (o.proposalFile !== undefined) {
    const raw = o.proposalFile === "-" ? await readStdin() : await fs.readFile(o.proposalFile, "utf8");
    if (Buffer.byteLength(raw) > 64 * 1024) throw new Error("proposal file is larger than 64 KB");
    let value: unknown;
    try { value = JSON.parse(raw); } catch { throw new Error("proposal file is not valid JSON"); }
    return ProposalInput.parse(value);
  }
  if (!flags) return undefined;
  if (o.proposeTarget === undefined || o.proposeBefore === undefined || o.proposeAfter === undefined) {
    throw new Error("a proposal needs --propose-target, --propose-before and --propose-after (before may be \"\" for an addition)");
  }
  return ProposalInput.parse({ target: o.proposeTarget, before: o.proposeBefore, after: o.proposeAfter });
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

program
  .command("update")
  .argument("<target>", "video file or review dir")
  .argument("<commentId>")
  .description("write the agent's status / plan / reply (and an optional script change proposal) on a comment")
  .option("--status <status>", `agent status: ${AGENT_STATUSES.join(" | ")}`, agentStatusArg)
  .option("--plan <text>", "what the agent will do / did")
  .option("--reply <text>", "short informative note for the reviewer on the card (never counts as a question)")
  .option("--applied-in <stem>", "version stem where the change landed, e.g. final_v3")
  .option("--seen-revision <n>", "human revision the agent acted on (default: the last one show, list --json, export or update gave you, else the current one)", intArg("seen-revision"))
  .option("--seen-messages <n>", "messages of the thread you have read (default: the ones show, list --json, export or update gave you; more than there are is refused); later ones stay open", intArg("seen-messages"))
  .option("--propose-target <kind:id[:field]>", "script change proposal: what it changes, e.g. text:s-hook:text, section:s-hook, animation:a-lt-1, guideline:g-1", proposalTargetArg)
  .option("--propose-before <text>", "the current text being replaced, copied exactly from the frozen script (a part of it is fine; \"\" = an addition)")
  .option("--propose-after <text>", "the proposed replacement text")
  .option("--proposal-file <file>", "the proposal as JSON {target, before, after} (\"-\" = stdin)")
  .option("--clear-proposal", "remove the proposal")
  .option("--json", "print the updated comment JSON")
  .action(
    action(
      async (
        target: string,
        id: string,
        o: {
          status?: AgentStatus; plan?: string; reply?: string; appliedIn?: string; seenRevision?: number; seenMessages?: number; json?: boolean;
          proposeTarget?: ProposalInput["target"]; proposeBefore?: string; proposeAfter?: string; proposalFile?: string; clearProposal?: boolean;
        },
      ) => {
        const proposal = await proposalFromOptions(o);
        const patch = { status: o.status, plan: o.plan, reply: o.reply, appliedIn: o.appliedIn, seenRevision: o.seenRevision, seenMessages: o.seenMessages, proposal };
        if (Object.values(patch).every((v) => v === undefined)) {
          throw new Error("nothing to update (pass --status, --plan, --reply, --applied-in, --seen-revision, --seen-messages or a proposal)");
        }
        const dir = await existingReviewDir(target);
        const comment = await updateCommentAgent(dir, commentIdArg(id), patch);
        const prop = comment.agent.proposal;
        const notCovered = uncoveredMessages(comment);
        const edited = isStale(comment) ? { revision: comment.human.revision, body: comment.body } : undefined;
        if (o.json) out(JSON.stringify({ ...comment, ...(edited ? { edited } : {}), ...(notCovered.length ? { notCovered } : {}) }, null, 2));
        else {
          out(`${comment.id} agent=${comment.agent.status}${prop ? ` proposal=rev${prop.revision}` : ""}`);
          if (edited) {
            out(`STALE: the reviewer edited ${comment.id} after you read it, so it stays open. This is how it is now:`);
            out((await renderComment(dir, comment)).join("\n"));
          }
          if (notCovered.length) {
            out(`NOT COVERED: the reviewer wrote this and you had not read it, so ${comment.id} stays open:`);
            for (const m of notCovered) out(terminalSafe(`  [${m.message}] ${m.text.trim().replace(/\n/g, " ")}${m.about ? ` (about ${m.about.path})` : ""}`));
          }
          if (edited || notCovered.length) out(`Once it is done too: frameback update ${comment.id} again with --status${edited ? ` --seen-revision ${edited.revision}` : ""}${notCovered.length ? ` --seen-messages ${comment.thread.length}` : ""}`);
        }
        if (o.json || edited || notCovered.length) await noteDelivered(dir, [givenOf(comment)]);
      },
    ),
  );

program
  .command("reply")
  .argument("<target>", "video file or review dir")
  .argument("<commentIdOrMessage>", "the comment to answer (e.g. c-0007 or 7); with --general, the first word of the message")
  .argument("[message...]", "message for the reviewer (thread)")
  .description(
    "append an agent message to a comment's thread (informative by default; --ask makes it a question the reviewer must answer). " +
      "--attach delivers files with it (prototypes, variations): the reviewer previews them in Frameback and can answer about one. " +
      "--general opens a message of your own at review level when there is no comment to answer",
  )
  .option("--ask", "the message is a question that waits for the reviewer's answer (shown as pending, warned about on submit)")
  .option(
    "--attach <path>",
    "a file to deliver with the message (repeat for several, up to 12). Inside the project folder (or the video's folder for a loose video): relative to it, relative to the current directory, or absolute",
    (value: string, prev: string[] = []) => [...prev, value],
  )
  .option("--label <text>", "caption for the --attach at the same position (repeat in the same order), e.g. --attach a.png --label \"A · warm\"", (value: string, prev: string[] = []) => [...prev, value])
  .option("--general", "open a message of your own about the whole video (no comment id): e.g. to deliver variations nobody asked for in a comment")
  .option("--json", "print the comment JSON")
  .action(
    action(async (target: string, first: string, rest: string[], o: { ask?: boolean; attach?: string[]; label?: string[]; general?: boolean; json?: boolean }) => {
      const dir = await existingReviewDir(target);
      const commentId = o.general ? undefined : commentIdArg(first);
      const words = o.general ? [first, ...rest] : rest;
      const message = words.join(" ");
      if (!message.trim()) throw new Error("the message is empty (frameback reply <target> <commentId> \"text\")");
      if ((o.label?.length ?? 0) > (o.attach?.length ?? 0)) throw new Error("more --label than --attach");
      const attachments = (o.attach ?? []).map((p, i) => ({ path: p, label: o.label?.[i] ?? null }));
      const c = await agentReply(dir, { commentId, general: o.general === true, text: message, asks: o.ask === true, attachments, cwd: process.cwd() });
      if (o.json) {
        await noteDelivered(dir, [givenOf(c)]);
        return printJson(withSnapshotPath(c, dir, await attachmentRoot(dir)));
      }
      const n = c.thread[c.thread.length - 1]?.attachments?.length ?? 0;
      out(`${c.id} ${o.general ? "opened" : o.ask ? "asked" : "replied"}${n ? ` with ${n} attachment${n === 1 ? "" : "s"}` : ""}`);
    }),
  );

program
  .command("review")
  .argument("<target>", "video file or review dir")
  .description("show the review state, or set it (agent: processing | delivered | closed, or reviewing to give it back with nothing to change)")
  .option("--state <state>", "processing | delivered | closed | reviewing")
  .option("--next-video <path>", "the next version's file (required with --state delivered; must exist)")
  .option("--note <text>", "why there is nothing to change (required with --state reviewing): the reviewer reads it as a message of yours")
  .option("--force", "skip the state-machine checks (processing only after submit, delivered only after processing, closed is final)")
  .option("--json", "print the review JSON")
  .action(
    action(async (target: string, o: { state?: string; nextVideo?: string; note?: string; force?: boolean; json?: boolean }) => {
      const dir = await existingReviewDir(target);
      let review = await readReview(dir);
      if (o.state) {
        if (!["processing", "delivered", "closed", "reviewing"].includes(o.state)) {
          throw new Error("--state must be one of: processing, delivered, closed, reviewing (the reviewer controls the other states)");
        }
        if (o.state === "reviewing" && !o.note?.trim()) throw new Error("--state reviewing needs --note with the reason there is nothing to change");
        review = o.state === "reviewing" ? await returnReview(dir, o.note!) : await setReviewState(dir, o.state as "processing" | "delivered" | "closed", { nextVideo: o.nextVideo ? path.resolve(o.nextVideo) : undefined, force: o.force });
      }
      if (o.json) return printJson({ review, counts: await countComments(dir) });
      out(`${review.id} state=${review.state} round=${review.round}${review.choice ? ` choice=${review.choice.variant}` : ""}${review.nextVideo ? ` next=${review.nextVideo}` : ""}`);
    }),
  );

program
  .command("carry")
  .argument("<fromVideo>", "previous version")
  .argument("<toVideo>", "new version (its review is created if needed)")
  .description("copy comments from a previous version's review for verification")
  .action(
    action(async (from: string, to: string) => {
      const fromDir = await existingReviewDir(from);
      const { dir: toDir } = await prepareReview(to, { carry: false });
      const carried = await carryComments(fromDir, toDir);
      out(`carried ${carried.length} comment(s) into ${toDir}`);
    }),
  );

program
  .command("export")
  .argument("<target>", "video file or review dir")
  .description("print a summary of the review for the agent (Markdown by default)")
  .option("--format <fmt>", "md | json", "md")
  .action(
    action(async (target: string, o: { format: string }) => {
      if (o.format !== "md" && o.format !== "json") throw new Error("--format must be md or json");
      const dir = await existingReviewDir(target);
      const given = (await listComments(dir, { includeDeleted: true })).map(givenOf); // before: what arrives meanwhile is not taken as read
      process.stdout.write(terminalSafe(await exportReview(dir, o.format)));
      await noteDelivered(dir, given);
    }),
  );

program
  .command("script")
  .argument("[reviewDir]", "video file or review dir whose frozen script to print")
  .description("print the script frozen for a review (what the reviewer saw), or validate a sidecar with --check")
  .option("--check <file>", "validate a <stem>.script.json sidecar (exit 1 with readable errors when invalid)")
  .option("--json", "print the script as JSON")
  .action(
    action(async (target: string | undefined, o: { check?: string; json?: boolean }) => {
      if (o.check) {
        const r = await checkScriptFile(o.check);
        if (!r.ok) throw new Error(r.text);
        return out(r.text);
      }
      if (!target) throw new Error("pass a review dir (or video), or `--check <file>`");
      out(await printFrozenScript(await existingReviewDir(target), Boolean(o.json)));
    }),
  );

program
  .command("check-name")
  .argument("<files...>", "file names or paths to check (only the base name is read; the files need not exist)")
  .description("check file names against the naming convention (PROTOCOL §9); exit 0 all valid, 1 some invalid, 2 usage error")
  .option("--json", "print [{name, ok, parsed?, code?, reason?}]")
  .exitOverride((err) => process.exit(err.exitCode === 0 ? 0 : 2))
  .action((files: string[], o: { json?: boolean }) => {
    const results = files.map((f) => {
      const name = path.basename(f);
      const r = parseAssetName(name);
      return r.ok ? { name, ok: true as const, parsed: r.asset } : { name, ok: false as const, code: r.code, reason: r.reason };
    });
    if (o.json) printJson(results);
    else for (const r of results) out(r.ok ? `ok   ${r.name}` : `fail ${r.name}\n     ${r.code}: ${r.reason}`);
    process.exitCode = results.every((r) => r.ok) ? 0 : 1;
  });

program
  .command("timeline")
  .argument("<videoOrEdl>", "a video (sidecar / edl.json next to it) or an edl.json")
  .description("print the timeline Frameback would show for a video")
  .option("--json", "print the timeline JSON")
  .action(
    action(async (arg: string, o: { json?: boolean }) => {
      const abs = path.resolve(arg);
      const isEdl = path.extname(abs) === ".json";
      const video = isEdl ? null : await probeVideo(abs);
      const resolved = isEdl
        ? await edlToTimeline(abs).then(({ timeline, warnings }) => ({ timeline, origin: "edl", sourceFile: abs, approximate: true, warnings }))
        : await resolveTimeline(abs, { videoDuration: video?.duration });
      if (!resolved) throw new Error(`no timeline found for ${abs} (expected <stem>.timeline.json or edl.json next to it)`);
      if (o.json) return printJson(resolved);
      printTimeline(resolved.timeline, resolved.origin, resolved.approximate, resolved.warnings);
    }),
  );

function printTimeline(timeline: Timeline, origin: string, approximate: boolean | undefined, warnings: string[] | undefined) {
  out(`timeline from ${origin}${approximate ? " (approximate)" : ""}${timeline.duration != null ? ` · ${timeline.duration.toFixed(2)}s` : ""}`);
  for (const t of timeline.tracks) out(`  ${t.id.padEnd(12)} ${String(t.items.length).padStart(5)} ${t.kind === "markers" ? "markers" : "segments"}  ${t.label}`);
  for (const w of warnings ?? []) out(`warning: ${w}`);
}

program
  .command("adopt")
  .argument("[dir]", "a project folder to move into the template")
  .description(
    "adopt the project template. Without flags: print the plan (dry-run, writes nothing). --apply <planHash> runs exactly that plan with a log in .frameback/adopt/; --undo [log] reverts it; --resume [log] finishes one that crashed or stopped. Moves only: never renames, deletes or overwrites",
  )
  .option("--json", "print the plan / result as JSON")
  .option("--apply [planHash]", "apply the plan whose planHash you reviewed (refused when the disk changed: plan_stale)")
  .option("--plan-hash <hash>", "same as --apply <hash>")
  .option("--only-clean", "with conflicts in the plan, apply only the bases without conflicts (otherwise --apply refuses)")
  .option("--include-final-named", "plan / apply versioned files whose name looks final like any other version (default: held back)")
  .option("--undo [log]", "revert an adopt (default: the latest one of <dir>); a log path alone also names the project")
  .option("--resume [log]", "finish an adopt that crashed or stopped (default: the unfinished one of <dir>)")
  .option("--status", "list the adopt logs of <dir> and their state")
  .option("--quiet-seconds <n>", "refuse while a moved review was written in the last N seconds (default 120)", intArg("quiet-seconds"))
  .action(action(async (dir: string | undefined, o: AdoptCliOptions) => adoptCommand(dir, o)));

program
  .command("mcp")
  .description("run the MCP server over stdio (for agents that speak MCP)")
  .option("--root <dir>", "default directory to search for reviews", process.cwd())
  .action(
    action(async (o: { root: string }) => {
      const { startMcpServer } = await import("../mcp/server.js");
      await startMcpServer({ root: path.resolve(o.root) });
    }),
  );

const skill = program.command("skill").description("agent skill helpers");
skill
  .command("install")
  .description("copy the frameback-review skill into a Claude Code skills directory")
  .option("--dest <dir>", "skills directory", path.join(os.homedir(), ".claude", "skills"))
  .action(
    action(async (o: { dest: string }) => {
      const source = path.join(packageRoot, "skills", "frameback-review");
      if (!(await fs.stat(source).catch(() => null))?.isDirectory()) {
        throw new Error(`skill files not found at ${source}`);
      }
      const target = path.join(path.resolve(o.dest), "frameback-review");
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.cp(source, target, { recursive: true });
      out(`installed ${target}`);
    }),
  );

await program.parseAsync(process.argv);
