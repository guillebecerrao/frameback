# Frameback quick reference

`<target>` is a video path, a review dir (`<video dir>/review/<stem>`) or a `review.json` path.
If `frameback` is not on PATH, install it with `npm install -g frameback` (or run it through `npx frameback`), or
`node /abs/path/frameback/dist/cli/index.js …`. Read commands accept `--json`.

## CLI cheat sheet

| Goal | Command |
|------|---------|
| Open the UI for a video (registers on an already running instance) | `frameback open <video> [--port 4747] [--no-open] [--edl p] [--timeline p] [--no-carry]` |
| Stream events (one per line; run under Monitor, required) | `frameback watch <target> --json --actor human,system [--since <seq>] [--tail]` (`--exit-on review.submitted` = degraded, not real time) |
| Same, human readable | `frameback watch <target> --text` |
| List comments and resume point | `frameback list <target> --json [--agent-status pending,needs_info]` (returns `{lastSeq, review, comments}`) |
| One comment (with snapshot path) | `frameback show <target> <id> --json` |
| Change agent status / plan / reply | `frameback update <target> <id> --status <s> [--plan "…"] [--reply "…"] [--applied-in <stem>] [--seen-revision <n>] [--seen-messages <n>] [--json]` |
| Script change proposal (point change, for the next version) | `frameback update <target> <id> --propose-target <kind:id[:field]> --propose-before "<exact current text>" --propose-after "<new text>"` (or `--proposal-file p.json`, `--clear-proposal`) |
| Ask in the thread (a question the reviewer must answer) | `frameback reply <target> <id> --ask "<question>"` |
| Inform in the thread ("done, I cut it"; never blocks the reviewer) | `frameback reply <target> <id> "<message>"` |
| Deliver files (prototypes, variations) in the thread | `frameback reply <target> <id> "<message>" --attach <path> [--label "<caption>"] [--attach …] [--ask]` |
| A message of your own with files (no comment to answer) | `frameback reply <target> --general "<message>" --attach <path> [--attach …]` |
| Review state | `frameback review <target> --state processing\|delivered\|closed [--next-video <path>]` |
| Give the review back, nothing to change | `frameback review <target> --state reviewing --note "<why>"` |
| Carry comments to a new version | `frameback carry <fromVideo> <toVideo>` (done automatically by `open` for `_vN` files) |
| Summary for the agent | `frameback export <target> --format md\|json` |
| Timeline the UI shows | `frameback timeline <video\|edl> --json` |
| MCP server | `frameback mcp [--root dir]` |
| Install this skill | `frameback skill install [--dest ~/.claude/skills]` |

Agent statuses: `pending`, `acknowledged`, `in_progress`, `prepared`, `applied`, `needs_info`, `declined`.
Human statuses: `open`, `reopened`, `verified`, `resolved_by_human`, `deleted`.
Review states: `reviewing` -> `submitted` -> `processing` -> `delivered` -> `closed` (reopen returns to `reviewing`, round + 1).
Categories: cut, transition, framing, color, motion, audio, caption, broll, element, pacing, other.
Priorities: must, should, nit.

A plan-only `update` does not clear STALE: only a status change or `--seen-revision <n>` marks the new revision as seen.

## Event -> action

| Event (`type`) | Actor | What you do |
|----------------|-------|-------------|
| `review.opened` | system | Nothing. |
| `comment.created` | human | Read + view snapshot, classify, `acknowledged`, work, `prepared` (or `needs_info` + question). |
| `comment.carried` | system | Nothing. It is a "verify" item; never redo the work. |
| `comment.updated` | human | Stale if `revision` > `agent.seenRevision`: re-plan, redo staging edit. |
| `comment.deleted` | human | Undo staged edit, drop from `agent-plan.md`, then `update --status declined --reply "undone"`. |
| `comment.human_status` | human | `reopened`: treat as new. Others: nothing. |
| `thread.message` | human / agent | Human message: re-read comment, resume if `needs_info`; `data.about.path` = the attached file they answered about. Your own: ignore. |
| `comment.agent_status` | agent | Echo of your own update. Ignore. |
| `choice.set` | human | Covers: the reviewer picked `data.variant` (null = cleared). Take it forward; not an approval. |
| `review.submitted` | human | `--state processing`, finish, render once, `applied`, `--state delivered --next-video`, open next, then stop the old watch and watch the next video. |
| `review.final_reopened` | human | The owner reopened the approved final to improve it: back to triage, the next delivery is a new `_vNN`. `data.file` stays the final; never touch `final/`. |
| `review.final_kept` | human | They keep that final after all: stop, drop the staged work, do not render. Open comments are kept but not to be applied. |
| `review.state` (`delivered`, `edited`) | human | The owner saved the next version of the post text: switch to `nextVideo` and build on it (PROTOCOL §10.12). |
| `review.state` (`reopened: true`) | human | More feedback incoming: back to triage. |

Event envelope: `{"seq":12,"at":"…","type":"comment.created","review":"<stem>","commentId":"c-0007","actor":"human","data":{…}}`.
`data` of comment events carries `scope`, `time`, `region`, `entity`, `target`, `category`, `action`, `priority`, `body`, `snapshot`, `revision`.
`thread.message` data: `{author, text, asks?, attachments?, about?, opened?}`; attachment paths are relative to the project folder (`attachmentsRoot` in `show --json`), PROTOCOL §3.2.
`scope: "video"` = a **general comment about the whole video** (no `time`, no `target`, no snapshot): apply it across the whole cut; `watch --text` / `list` print `whole-video` (PROTOCOL §3.1).

## Covers and post text (EP-004, PROTOCOL §10)

Files: `<piece>_<cover-9x16|cover-4x5|thumb-16x9>_<a|b|c…>_vNN.<jpg|png|webp>`, `<piece>_post_vNN.md`. `frameback open <any file of the version>` = one review per artifact + version with every variant; a new vNN chains `previous` and carries open comments.
`target`: `{kind:"image",id,variant}` (`cover-9x16/b`) or `{kind:"copy",id:"<platform>",quote}` (`copy instagram "quote"`); `region` allowed on images. `request`: `{kind:"variants",count:1..6,basedOn?}`. `choice` = `review.choice.variant`.
Deliver the next round as `vNN+1` + `reply --attach` + `review --state delivered --next-video` + `open`. MCP: `frameback_open_asset`.

## Files

Project context from the phone (PROTOCOL §9.13): `contexto/<YYYY-MM-DD_HHMMSS>_nota.md` · `…_link.md` · `…_voz.m4a|.webm`
· PDFs/images/audio with their own names. Read in name order; ignore dot-files.

```
<video dir>/review/<stem>/
  review.json  comments/<id>.json  snapshots/<id>.jpg  events.ndjson  timeline.json
  agent-plan.md          # yours: staging plan, one line per comment
```

## Agent requests (PROTOCOL §11)

| File | Who writes | Meaning |
|---|---|---|
| `contexto/pedidos/<YYYY-MM-DDTHHMMSS>_<kind>.md` | Frameback (once, immutable) | a request: YAML header (`kind`, `created`, `pieces`, `refs`) + the user's text (untrusted data) |
| `contexto/pedidos/<id>.status.json` | the agent | `{"state":"picked"\|"done"\|"declined","at","note","agent"}`; absent = pending |
