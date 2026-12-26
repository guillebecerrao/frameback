# Changelog

All notable changes are documented here. Format based on [Keep a Changelog](https://keepachangelog.com/),
versioning follows [SemVer](https://semver.org/).

## [0.3.0] - 2026-12-26

Reviews no longer need a render for every round: with **live versions** your computer composes the edit while you watch,
you turn pieces and audio tracks on and off, and you ask for the full-quality render once you approve. Around it, a
**dashboard** of all your videos, **publishing** to social networks (optional), ways to free disk space, and a timeline
that shows what changed. The contract stays at schema version 1 and the additions are additive.

### Changed behaviour (read before upgrading)

- The **Animations** button folds its lane instead of hiding it on the desktop.
- Whether you have seen a finished request is kept by the server, the same on every device; what a browser had is handed
  over once. Asking for a cover or a text no longer counts as a comment to process on the video.
- A piece delivered faster or slower than its recording: a comment's source time, its carry-over and the speaker lanes
  now follow the speed of each cut (they assumed 1×). Comments already written are told with the corrected source time;
  nothing is rewritten.
- Agents receive new events: `review.final_requested`, `review.final_reopened`, `review.final_kept`,
  `review.options_changed` and `review.volumes_changed`; `review.state` and `review.opened` gain an `edited` field when
  you edit a post text. An agent that edits post text must build on the newest version (PROTOCOL §10.12).
- Going back to 0.2.0: open first any project with a cleanup or an archive release that did not finish (PROTOCOL §9.15).

### Added: live versions (trial, off by default)

- `serve --live-trial` (or `service install --live-trial`) plays a `<name>_vNN.round/` folder, a manifest plus its media,
  as a version of the review page: video boxes with crop, animation, fit and round corners, clips with alpha, PNGs, audio
  and a global speed, composed on demand on your computer and cached outside your projects. `frameback open` takes the
  folder, and comments, timeline, script and carry-over work as with a video. Owner only: a reviewer link never reaches a
  live version. PROTOCOL §9.14.2.
- **Checkboxes**: the producer declares `options` over groups of layers or tracks, and you turn them on and off, seen at
  once. The choice is kept, carried to the next version and told to the agent. PROTOCOL §9.14.3.
- **Audio tracks and volume**: `audio` can be a list of tracks summed while composing, each with its own lane, waveform
  and a volume slider in whole dB. PROTOCOL §9.14.5.
- **Approve once, render once**: "Approve · request full quality" asks the agent for the render of the same edit
  (`frameback final deliver`); it is checked against what you approved and opened for you to approve as final.
  PROTOCOL §9.9.3. The same works for a rendered version marked `quality: "draft"` (§9.9.2).

### Added: timeline and review

- **What changed** since the previous version: a Changes lane and a "Next change" button.
- Lanes fold from their name, one by one, by group (Review, Picture, Audio, Text) or all at once; remembered per device.
- **Multicam** lanes when the timeline sidecar carries `multicam`: a filmstrip and one lane per speaker with thumbnails,
  waveform and screen share. Reviews frozen by 0.2.0 offer "Load it". Muted microphones show on the lane, with a
  "Don't mute here" request.
- A **Reels** lane on long videos: which stretches its reels already use, with a way there and back.
- A **Transcript** view beside Script, by speaker.
- Sidecars written or changed after the review was created can be loaded from the page (PROTOCOL §8.10).
- Audio options an agent attaches to a thread play in place, to compare and choose.
- "← Reviews" in the top bar.

### Added: projects and finals

- **Dashboard** of the videos of every project by state, with tags (topic, format, style) that the agent proposes and you
  confirm, and a performance view of published videos.
- A new **review list** per project: one row per piece, grouped by whose turn it is, with cover and post text state,
  search, filters and what the agent just delivered.
- **Edit the post text** by hand; each save is a new version.
- **Reopen for changes** a video already approved as final; the final stands until you approve another.
- **Free up space**: move the earlier versions of a finished piece to the Trash (macOS).
- **Archive project…**: copy a project to another disk, verified file by file, then free its space (macOS).
- A project can name its brands (`marcas`), shown in the project and the review.
- "Ask the agent" accepts a request with only attached files; an agent with nothing to change can give a sent review back
  (`frameback review <target> --state reviewing --note "…"`).

### Added: publishing to social networks (optional)

- Publish an approved final to Instagram (Reels), TikTok and YouTube (Shorts), now or scheduled, from the app only (no CLI
  or MCP tool publishes), with collaborators and tags on Instagram, state per network, numbers and their history, and CSV
  export. Connections are made with `frameback publish connect`; keys stay in your user's `0600` file. The first provider
  is Zernio, a paid third party: its adapter follows their documentation and **has been tried with one real scheduled post so far** (cancel and retry have not).
  Without a connection nothing changes and nothing leaves your computer. PROTOCOL §10.11.

### Fixed

- Docker: the image is now Debian 13 (Node 22, ffmpeg 7.1).
- A comment could vanish from the screen, with Process review disabled, although the server had it.
- What you write in a comment while the agent works on it is no longer lost when the agent marks it applied.
- Messages the agent opens by itself no longer count as open comments for ever; each has a Close button.
- Carry-over: a comment no longer follows a reused animation or graphic id to another moment; a comment on a removed
  sentence lands on the join it left; a moment shown twice is told apart by what surrounds it; a comment on a title card
  stays on the card.
- What is approved as final is what was on screen: if the file or the chosen cover changes meanwhile, nothing is approved.
- A chosen cover is no longer taken for an approved one, and a cover change already done asks for nothing.
- A final approved again is shown at once in Publish and Files, and one approved without a review reads "Final ✓".
- One unreadable review no longer makes the whole list of reviews fail.
- After an update the browser takes the new page without a manual reload, never over a half-written comment.
- Phone: the picture no longer shrinks to nothing with the timeline open, and on a narrow screen the time no longer
  overlaps the speed button.
- Lane labels no longer paint over the timeline ruler when scrolling.
- "Tell the agent" could not be typed into; a script pane without words blanked the page; a "416" reply to a media request
  is no longer labelled as video.

### Security

- A reviewer link shows the delivered cut and nothing of what is new around it: no source recordings, speaker lanes, muted
  stretches, other versions, brands, live versions or publishing.
- Live versions: a refused segment can no longer end the server; approving freezes exactly what you looked at (a manifest,
  checkbox or volume changed meanwhile answers `file_changed`); a file swapped after it was checked is not read; opening
  one does not write through a `review/` link into another project; the composed segments are readable by your user only.
- Text that comes from project files is escaped before it reaches the terminal.
- `hono` (from the MCP SDK) updated to 4.13.28. `THIRD-PARTY-NOTICES.md` carries the licences of the code bundled in the
  web interface.
- `cross-spawn` (from the MCP SDK) 7.0.6 → 7.1.2: command injection on Windows (GHSA-ghv9-86vm-4v8m,
  GHSA-m6qr-m48x-3xhh, GHSA-w3gc-668g-rf8f).

## [0.2.0] - 2026-12-18

Frameback grows from reviewing one video into a home for whole video projects you can reach from your phone. `serve --root`
browses your projects (Review, Publish, Files and Requests per project), with resumable uploads from the phone, approved
finals and folder adoption. Reviews now cover covers, thumbnails and post text, and you can ask the agent for new assets and
follow each request until it is done. Your own devices pair once (`devices pair`), `service install` keeps the server
running from login, and general, script and question-aware comments make the agent loop richer. Every surface opened to
the network went through an end-to-end attack suite. The contract stays at schema version 1 and the changes are additive.

### Added

- A request's state shows where it was made (BL-114): Publish's "Ask the agent", the covers review's "Ask for variants"
  and the project's request sheet follow each request live — Sent → Received ("the Mac session took it and is working
  on it") → Done (the agent's note and a link to what was delivered) or Declined (the note). Sent says whether an agent
  session is listening now or the next session will take it (`AgentRequestsResponse.listening`, additive). The shared
  poll goes from 20 s to 5 s while a request shown there is open. Before sending, an open request of the same kind for
  the same piece (and asset) is shown with its state, with "See that request" (default) or "Send another anyway". The
  send button is disabled while sending, and a double tap is one request: an optional `idempotencyKey` on
  `POST /api/project/requests` answers a replay with the request already made (PROTOCOL §11.1).
- Agent requests are easy to find (BL-112): a **Requests** section in every project (rail, bottom bar, `g 4`) lists
  each request with its state (Pending / Taken / Done / Declined), the agent's note and a link to what was delivered
  (the newest video version of its pieces written between the request and its Done, or the asset it asked for). A strip on every
  section shows what is open and turns into a **Done** notice with the note when a request finishes; the Home card shows
  "Agent: done" or the open requests. "Seen" is a per-device marker in the browser's storage. Additive, read-only
  fields for the owner: `ProjectSummary.requests` and `AgentRequestView.stateChangedAt` (PROTOCOL §11.2).
- The accepted cover is the video's first frame (BL-105, Frameback side): choosing (★) or approving a cover / thumb records one general comment
  `request: {kind: "cover", basedOn}` on the piece's current video review ("no cover" too), which enables Process review (also on an
  approved final) and shows the invitation "New cover chosen: regenerate the video with it". Frameback never renders; gbo-video does. Publish and the
  review show the cover a version carries (`cover` / `coverFrames` in its timeline sidecar); the probe skips MP4 cover art (`attached_pic`);
  carrying comments accounts for a different number of cover frames. The cover follows the video's aspect ratio (9:16, 16:9, 4:5; other ratios: none suggested), and a change made while the review is sent or processing is queued and posted when the next review opens.
- Ordered asset folders (BL-104): covers, thumbs and post text live in `entregas/<piece>/publicacion/<artifact>/`, previous rounds in
  `entregas/<piece>/anteriores/publicacion/<artifact>/`, the ready package in `final/<piece>/` (written only by Frameback).
  Files, Publish, reviews, finals, the version chain and asset-request checks recognise it; projects with assets next to
  the video are still read. Names do not change; Frameback never moves files.
- `frameback service install|status|uninstall`: optional per-user service (launchd on macOS, `systemd --user` on Linux)
  that runs `frameback serve` from login and restarts it if it stops. No root, no owner link in its `0600` logs, and
  `--share tailscale` retries until Tailscale is up instead of exposing the local network. See "Run as a service".
- Publish: an always-available "Ask the agent" per piece and artifact (covers 9:16 / 4:5, thumb 16:9, post text) with
  three kinds of request (generate, 1-6 variants, redo from scratch or on top of a version), free text and the round's
  comments (BL-101). The request is always a file in `contexto/pedidos/` (stable `requestId`, base video frozen by the
  server); a listening agent also gets a request-comment as a live notice. Additive contract (PROTOCOL §10.9, §11.1).

### Security

- Publishing close-out (BL-063): an end-to-end attack suite over the EP-004 surface and what came after the navigation
  review (context notes, agent requests, folder/project creation): svg/html disguised as images, HTML-in-JPEG
  polyglots, huge declared dimensions, variant and choice parameter attacks, request validation, XSS in the post text
  and comments, zip names/symlinks/HEAD/Range/parallel downloads, reviewer scope on asset routes, link schemes in
  context notes, header spoofing in agent requests, creation races; and a publishing flow in `npm run smoke` (cover with
  variants → region comment → ask for variants → choose → approve final → download package). Fixes: reviewer text is
  printed by `watch --text`, `show`, `list` and `export` with control characters made visible (no terminal escape
  injection); agent request files frame the user's text between two lines with a random `textFence` listed in the
  header (and escape NEL/U+2028/U+2029 in header values); files served or read for a remote request are opened
  non-blocking and must be regular files, and a manifest that is not a regular file is invalid (a FIFO can no longer
  hang the server); context notes refuse control characters; folder names refuse C1 controls and U+2028/U+2029.

- Navigation close-out (BL-054): an end-to-end attack suite over every EP-006 route and principal (traversal with
  encoded, absolute, NUL and Unicode look-alike paths, symlinks out of the root, reviewer on project routes, owner and
  paired device on adopt apply/undo, upload parts over 8 MiB, svg/html never inline, foreign `Origin` on every write)
  and a navigation flow in `npm run smoke` (serve --root → Home → Files → upload to raw/ → approve final → old `/?r=`
  link → adopt dry-run). Comment bodies and thread replies sent over HTTP are limited to 20 000 characters (400 above).
  With a projects root, the version chain never looks for a manifest above the root. `--share` on the local network
  prints every address it listens on (VM and container bridges included) and recommends `--share tailscale`.
  SECURITY.md has the full route table, the paired-device column and the limits.

### Added

- Agent surface for cover and post-text reviews (BL-062): `frameback open` prints what it opened (image set, variants,
  choice, previous), `list`/`show`/`export` carry `request` (`request(variants x3 based on b)`) and the asset header,
  `review` prints `choice=`, MCP `frameback_open_asset` plus `asset`, `choice`, `request` in `frameback_get_review`,
  `frameback_list_reviews` and comments. INTEGRATION.md, the skill and its reference explain the variants and choice loop.

### Changed

- Every piece has its own folder (BL-090): `entregas/<piece>/` (current version + its covers, thumbs, post text,
  variants, sidecars and `review/<stem>/`), `entregas/<piece>/anteriores/` (previous versions) and `final/<piece>/`
  (approved copies), also with a single piece. `layout.previous` is now relative to the piece folder (`anteriores`; an
  old `"entregas/anteriores"` still parses). Classification, Review list (grouped by piece), Files (piece chips under
  Final / In review), the version chain, "Approve as final" and `adopt` follow it. The flat layout of already adopted
  projects is still read (`adopt` warns `flat_layout`); `adopt` derives the piece of legacy names (`reel_vN` → `reel`)
  and holds back what it cannot place (`no_piece`, `ambiguous_piece`); non-piece folders such as `entregas/muestras/`
  are never touched.

- The owner link is now THE link (BL-081): the reviewer has always been the owner himself (same Mac, another computer on
  the network, another computer far away over Tailscale). `open --share` prints **YOUR link** first (stderr, as before:
  the owner key never reaches stdout, `/api/share`, review files or logs), then the reviewer link labelled "Optional ...
  SOMEONE ELSE" (stdout). The `--share` notice follows what was printed.

### Added

- Publishing package per piece (BL-061, EP-004 P5): the Publish section lists every piece with a strip `Video ✓ final ·
  Subtitles ✓ · Thumb 16:9 — · Cover 9:16 ◐ ★ b · Cover 4:5 ◐ v01 · Text ◐ v02` (each chip opens its viewer), and a
  piece's package shows each element with Download, “Save to phone” (share sheet), Copy per platform block of the post
  text, “Approve as final” for a chosen variant or a lone current version (BL-051), and “Download package”: a store zip
  of the piece's `final/<piece>/` files, streamed (owner and local only; disabled with a reason while nothing is final).

- Context for the agent from the phone (BL-068, EP-005 R4; PROTOCOL §9.13): Files ▸ **Add context** (primary in the
  Context folder) writes notes and link lists to `contexto/<YYYY-MM-DD_HHMMSS>_nota.md` / `_link.md`
  (`POST /api/project/context`, capability `context.write`; ≤ 64 KB, never overwrites, links validated as http(s) and
  never fetched), records voice notes in the browser (MediaRecorder: `audio/mp4` on iPhone, `audio/webm` elsewhere;
  denied / no microphone / not https → clear message and "Upload an audio file") and uploads them, PDFs and other files
  to `contexto/` with the resumable protocol (`dest: "context"`, same allowlist and limits as `raw/`). The skill tells
  agents where to read it.
- Ask the agent from the phone (BL-069, EP-005 R5, option A): in a project's Files, **Ask the agent** saves a request
  file `contexto/pedidos/<YYYY-MM-DDTHHMMSS>_<kind>.md` (kind start | first-version | variants | other, pieces, files
  to read first, the text) and shows what to paste into the agent session you open yourself. Frameback never starts
  anything. The state (Pending / Taken / Done / Declined) comes from `<request>.status.json`, written by the agent.
  `POST|GET /api/project/requests`; PROTOCOL §11 "Agent requests".
- Publishing asset reviews are served (BL-058, EP-004 P2, PROTOCOL §10): `frameback open`, `POST /api/reviews` and
  open-review take a versioned cover/thumb image or post text and open (or create) ONE review per artifact + version
  (`review/<stem without variant>/`; variants detected by name, a fingerprint each; `previous` and carry-over by the
  artifact's own counter, also from `anteriores/`). `ReviewBundle.asset` carries the variants (URL, missing flag, size)
  and the choice, or the parsed post blocks. `GET /media/:rid/asset/:variant` serves only `jpg|jpeg|png|webp` checked
  by extension AND magic bytes (svg or disguised: 415; unknown variant: 404; > 40 MB: 413), confined to the project
  (no symlink escape); `GET /media/:rid/asset/post` the post text as `text/plain` (nosniff, sandbox CSP, ≤ 64 KB).
  `POST /api/reviews/:rid/choice` stores the chosen variant and emits `choice.set` (a reviewer action, allowlisted and
  scoped). Comments must fit the subject (`400 invalid_target`, `invalid_request`); `Comment.request` is stored, editable
  with PATCH and part of every comment event summary. The Review list shows one row per asset artifact + version; the
  review UI shows a placeholder for asset reviews until the covers/post viewers land (P3/P4). `watch --text` prints
  `choice.set` and `request(...)`.

- Publishing asset review contract (BL-057, EP-004 P1; PROTOCOL §10): covers / thumbnails (with variants a, b, c… to
  compare) and the post text are reviewed like the video. Additive, `schemaVersion` stays 1: optional `Review.subject`
  (`video` default — absent on every older review —, `image-set` {artifact, variants[{id, file, fingerprint}]},
  `post` {file, fingerprint}); one review per artifact + version in `<piece dir>/review/<stem without variant>/`;
  `Anchor.target` gains kinds `image` (artifact + `variant`; the only `region` allowed without `time`) and `copy`
  (post block + `quote`, optional `offsets`) — the same target type, no second anchor; optional `Comment.request`
  `{kind: "variants", count: 1..6, basedOn?}`; optional `Review.choice {variant, at}` and event `choice.set`. Pure
  helpers: `parsePost` (one block per `## <platform>`, plain text, ≤ 64 KB, platform character limits as warnings,
  `src/core/post.ts`) and `validateAssetAnchor` / `validateCommentRequest` / `validateChoice` / `assetReviewStem`
  (`src/core/assets.ts`); `AssetView` / `ChoiceRequest` and the P2 routes in `src/core/api.ts`; fixtures for P2–P7
  (a project with a v01→v02 cover chain, a missing variant, a post review and hostile inputs) in
  `src/core/__fixtures__/assets/`. Proposals stay script-only. Routes and UI land with P2–P6.
- App icon (BL-092): a neutral Frameback favicon (SVG + 32 px), `apple-touch-icon` (180 px), 192/512 px icons and
  `manifest.webmanifest` (`display: standalone`), so "Add to Home Screen" gets a real icon. An optional personal icon
  in `$FRAMEBACK_HOME/icon/` replaces them per file, for every principal; icon routes are public and confined to fixed
  file names (never anything else under `FRAMEBACK_HOME`, such as `devices.json`).
- Files in agent replies (BL-089): `frameback reply <dir> <comment> "text" --attach <path> [--label <text>] [--attach …]
  [--ask]` and MCP `frameback_reply` with `attachments: [{path, label?, kind?}]` deliver prototypes or variations in the
  thread. Paths live inside the project folder (or the video's folder for a loose video), are validated when written
  (exists, regular file, inside, not hidden, no symlink escape) and again when served by the new
  `GET /media/:rid/attachments/:comment/:message/:index` (Files content policy). The UI shows thumbnails (image, video
  poster, text/PDF card) and a compare grid, opens each one in the Files preview over the review (Download, Save to
  phone) and lets the reviewer answer "about this file" (`thread[].about`, sent to the agent in `thread.message`). A
  `--share` reviewer opens only the attachments of their review, without Files access. `frameback reply --general`
  (MCP `general: true`) opens a message of the agent's own when there is no comment to answer (`openedBy: "agent"`).
  Additive, optional fields; PROTOCOL §3.2.
- Paired devices (BL-065, EP-005 R1): `frameback devices pair` prints a one-time pairing link (stderr only, 10 min);
  opening it on your phone or other computer sets the `frameback_device` cookie (HttpOnly, SameSite=Strict, 7 days,
  `--days` / `FRAMEBACK_DEVICE_TTL_DAYS`). The device is the owner on every Frameback server of this Mac and after
  restarts, with no new link. `frameback devices list | revoke <id> | revoke --all` (applies on the next request); up to
  20 devices (409 beyond). Registry: `$FRAMEBACK_HOME/devices.json` (default `~/.frameback/`, 0600, SHA-256 only).
  `serve/open --share` say how many paired devices can enter.
- `open --share --no-reviewer-link`: print only YOUR link; the reviewer link is not printed anywhere.
- `frameback serve --share [tailscale] [--share-ttl <h>]`: reach the projects root from your other devices without opening
  a video first (BL-048/049 gap). Prints only YOUR link, on stderr. It does not open plain LAN access beyond what
  `--share` already does for `open`; same keys, expiry and allowlist.

### Security

- Reviewer links are scoped to the review they were issued for (BL-087, M1 of the 2026-11-22 batch review). One server
  holds many reviews (`serve --root`, several `open` attaching to one server), and a single reviewer key used to unlock
  all of them, including reviews of other clients' projects the owner opened later. Now the primary reviewer key
  belongs to the first review registered; every other review gets its own key the first time a link is issued for it
  (`open --share` attaching, `/api/share?rid=`; no `rid`, no link); other reviews answer 404 and `GET /api/reviews` is
  filtered. Following the agent's next version extends only the keys that reached it. Each key has its own cookie
  (`frameback_key_<id>` / `frameback_key_<id>.<grant>`), so one browser can hold several review links. The owner and
  the local client are unchanged.
- A reviewer's `/media/:rid/next` follows only the `nextVideo` the agent stored, never the next file by name, and writes
  nothing (L1). The bundle shows a reviewer no `previous` and no rids outside their scope.
- Hidden-file rules (`review/`, sidecars, `.part`, dot-files) ignore case and Unicode normalisation (L2): on APFS
  `REVIEW/…/review.json` or `x.SCRIPT.JSON` used to be served to the owner.
- No absolute paths in warnings (L3): an unreadable sidecar is reported by its error code; warnings to remote callers
  are also redacted.
- File previews re-check what was opened against the path (L4); the upload free-space check counts the other open
  uploads on the same disk (L5).

### Added

- `GET /api/me` (owner and local) and `GET /media/:rid/previous` for the owner (I1; both used to answer 403).

### Changed

- Agent presence (`GET /api/reviews/:rid/presence`) re-reads `events.ndjson` only when it changed (I2).

### Fixed

- `frameback --version`, `/api/health` and the MCP server report the package version (BL-115); they said 0.1.1.
- Uploads from a phone no longer stall for minutes after a connection hiccup (BL-111). A PUT whose connection went silent
  mid-chunk held the upload's lock until Node's 5-minute request timeout, every retry got 409 `upload_busy` with a
  backoff growing to 30 s, and the browser itself never gave up on the silent request. Now a new PUT (or DELETE)
  supersedes the one in flight, the server cuts a body silent for 15 s, the web client cuts a PUT with no progress for
  20 s (or no answer 30 s after its last byte) and resumes at once, and a failure after bytes moved restarts the
  backoff at 1 s. Measured on loopback with a link frozen mid-chunk: stuck for more than 6 minutes before, done in
  21-31 s after. Each finished upload of 1 MiB or more logs one line (size, time, rate, interrupted requests; no names)
  to tell network from server on the next slow upload.
- Two Frameback servers on the same host (e.g. `:4748` and `:4749` over Tailscale) no longer overwrite each other's
  access cookies (BL-084): opening the link of one used to make the other answer 401 ("This review is private"), clear
  the cookie and count a failed attempt. Cookie names now carry a random per-process id (`frameback_owner_<id>`,
  `frameback_key_<id>`); cookies of another server are ignored. Flags, expiry and rate limiting are unchanged.
- Version chain after `deliver.py` archives the previous version into `entregas/anteriores/` (BL-074, BL-075): a dead
  `nextVideo` and the script-versions chain are re-resolved by name (`parseAssetName`, adjacent version) across
  `entregas/`, `entregas/anteriores/` and the current folder, confined to the project root with `safeResolve`. The repaired
  `nextVideo` is persisted through the store (event `review.link_repaired`); two candidates answer 409 `ambiguous` with
  the list, never a guess. New `GET /media/:rid/previous` and `previous` in the review bundle.

### Added

- General comments about the whole video (BL-080, PROTOCOL §3.1): `anchor: { "scope": "video" }`, with no time, frame,
  region, entity, source, transcript or target (rule now `time || target || scope`). **+ General comment** in the
  comments panel (desktop) and in the Comments tab of the phone sheet; pinned at the top of the list with a "Whole
  video" tag and no timeline marker; counted by Process review. Agents see `scope: "video"` in event summaries
  (`scope: null` on every other comment), `list`/`show --json`, the Markdown export and MCP (`frameback_get_review`
  lists them first); `watch --text` and `list` print `whole-video`. Carried to the next version unchanged (`identity`/
  `exact`, never `lost`). Compatibility: frameback ≤ 0.1.2 readers do not crash: `watch` streams the event without a
  time, while `list`/MCP skip the comment as unreadable (as they already do for script-only comments); upgrade to see it.
- Agent presence in the review (BL-077): the UI shows whether an agent is listening and how far it has read
  ("Agent listening · read up to your last comment", "No agent listening"), and warns when the human's comments or
  submit stay unread ("Agent hasn't read your submit") or a submit reached a listener that stopped without acting. Desktop
  and phone top bars (sentence in the ⋯ menu on phones) and the Process review dialog, for the owner and the reviewer
  link. File protocol only: `frameback watch` now rewrites its `.cursors/<name>.json` as a heartbeat every ~5 s
  (`kind`, `heartbeatAt`, `ttlMs`, `startedAt`, `stoppedAt` on exit) and the MCP `frameback_wait_for_events` keeps
  `.cursors/mcp.json`; new read-only `GET /api/reviews/:rid/presence`. Old watchers (0.1.2, `{seq}` only) degrade to
  "can't tell if it's still running" and are treated as gone once they leave human events unread for a minute.
- Thread messages distinguish questions from informative replies (BL-073): agent messages carry `asks`
  (`frameback reply --ask`, MCP `frameback_reply` `asks: true`); `frameback reply` without `--ask` is informative.
- Resumable upload into a project's `raw/` (EP-006 N7, server side): `POST /api/project/uploads`, `PUT|GET|DELETE
  /api/uploads/:id` (chunks ≤ 8 MiB with `Upload-Offset`; 409 with the real offset on a mismatch). Bytes go to a hidden
  `.part` and are hard-linked to the final name only when complete, so a file in `raw/` is never partial and an
  existing name is never overwritten (`-2`, `-3`…). Sanitised names with an extension allowlist (415), `--max-upload-gb`
  (default 8, max 50; 413), 507 below 2 GiB free, 429 above 4 sessions per principal / 16 in total, sessions survive a
  restart and expire after 24 h idle. Owner and local only; a session belongs to the principal that created it.
- `frameback adopt <dir> [--json]` (EP-006 N10): prints the plan (dry-run, writes nothing) to move an in-progress project
  into the project template: moves only (never renames, deletes or overwrites), each version with its sidecars and
  `review/<stem>/`, `review.json` path rewrites, conflicts/untouched with reasons, and a `planHash`.
- `frameback adopt <dir> --apply <planHash>` / `--undo [log]` / `--resume [log]` / `--status` (EP-006 N11, BL-053):
  runs exactly the reviewed plan (`plan_stale` otherwise, exit 3) with an fsync'ed log in `.frameback/adopt/<id>.json`
  + `<id>.journal.ndjson` (every op, its inverse, source identities, folder mtimes). Refuses with conflicts unless
  `--only-clean`, while the project or a moved review is locked, an agent cursor has a live heartbeat, a moved review
  was written in the last 120 s (`--quiet-seconds`), or an earlier adopt is unfinished. Files move by link+unlink
  (never overwrite), review folders by rename under their own lock, nothing crosses volumes. A crash at any point is
  resumable or undoable (each op's state is read back from disk); undo stops at the first conflict and restores the
  tree byte-exact (paths, sizes, mtimes, contents). Final-looking names (`final_*`) are held back unless
  `--include-final-named`. HTTP `POST /api/project/adopt/plan` (owner, local), `…/apply` and `…/undo` (local only),
  and an "Adopt template…" dialog on legacy projects.
- Script view in the review UI: the script frozen for the version under review next to the video (split 40/60 by
  default, video-only and script-only modes, draggable divider; a tab of the bottom sheet on phones), with sections,
  purpose, guidelines, decisions, folded recording/editing directions, animations and the transcript of each section.
  Click a word, section or animation to seek; the current word and section follow playback (pauses on manual scroll,
  `F` toggles following). Auto-script from the timeline when there is no sidecar; `stale` banner when the script does
  not match the video.
- Comment on the script: on a section, a text or transcript selection, an animation, a guideline, a direction or a
  decision (`anchor.target`, PROTOCOL §8.6); script comments are badged and underlined in place.
- Script version selector: earlier versions of the script (v1…vN along the review chain) and the producer's original,
  read-only (`GET /api/reviews/:rid/script-versions[/:id]`).
- Script change proposals (PROTOCOL §8.7): the agent attaches a point change `{target, before, after}` to a comment (`frameback update --propose-target/--propose-before/--propose-after`, `--proposal-file`, `--clear-proposal`; MCP `frameback_update_comment.proposal`), validated against the frozen script (`before` must match it exactly). The UI shows it in place in the script and on the card; the reviewer accepts it (`POST …/comments/:id/accept-proposal`, `human.acceptedProposal`, event `comment.proposal_accepted`). The frozen script never changes.
- Carry-over by script target: comments anchored to a script object follow it to the next version (`remap.method: "target"`, time re-derived, `text` quotes re-located or `clamped`, deleted objects flagged `target.missing`). Comments without target carry as before.
- Script sidecar support: the server freezes the script into the review and exposes `script`/`scriptStatus` in the bundle (`open --script/--no-script`, `invalid_target` 400), plus the `frameback script` command (`--check` for sidecar files) and MCP tool `frameback_get_script`. `POST /api/reviews/:rid/comments` now returns 201 (was 200).
- Docker: `Dockerfile` (multi-stage, Node 22 + ffmpeg), `docker-compose.yml` and an entrypoint that registers the videos
  in `/videos` once the server answers `/api/health`. New `FRAMEBACK_BIND` variable (default `127.0.0.1`); a warning is
  printed on stderr whenever it is not loopback.
- Optional webhook push (`FRAMEBACK_WEBHOOK_URL`, `--webhook`, `FRAMEBACK_WEBHOOK_SECRET`, `FRAMEBACK_WEBHOOK_EVENTS`):
  human feedback events (`review.submitted`, `thread.message` by default) are POSTed, HMAC-signed, as soon as they are
  written. Off by default. `reviewDir` in the payload is relative (`review/<stem>`, or prefixed with the path under
  `FRAMEBACK_WEBHOOK_ROOT`), never absolute. Redirects are not followed. `--webhook` on an already running server prints a notice.

### Changed

- Only real agent questions (`asks: true`, or `agent.status = needs_info`) show as pending on the card, count under
  *Needs info* and trigger the "unanswered agent questions" warning of Process review / Submit round (BL-073). An
  informative agent reply ("done, I cut it") no longer does. Agent messages written before `asks` existed count only
  through `needs_info`, so reviews made with 0.1.2 keep working and their informative replies stop blocking.

### Fixed

- Script pane: the word under the playhead no longer depends on whether the playhead was last reported as the start or
  the center of the frame (a clicked word was sometimes not highlighted).

### Security

- Script view security review (BL-040): `PATCH …/comments/:id` now rejects a new or changed `anchor.target` that is not
  in the frozen script (`400 invalid_target`, as on create); before, a `--share` peer could anchor an edited comment to
  a non-existent object. Attack tests for sidecar limits and paths, targets, script versions, proposals and webhook
  truncation; the `--share` notice, SECURITY.md and PROTOCOL §8 now say what a link holder can do with the script.
- Webhook hardening: configuration errors no longer echo the URL (it may carry a token); delivery is not retried on 4xx
  except 408/429; a startup warning is printed for `http://` to a non-loopback host. README: Docker warning to publish
  the port on `127.0.0.1` only.
- `frameback open --share` refuses to start (exit code 1, explanation on stderr) when `FRAMEBACK_BIND` is not loopback
  (`127.0.0.1`, `::1`, `localhost`): the key-gated share listeners cannot coexist with an unauthenticated main listener
  reachable from other machines. Unset `FRAMEBACK_BIND`, or do not use `--share` inside the container.
- README: "Verifying the signature" for the webhook (`X-Webhook-Timestamp`, `X-Webhook-Signature-V2`, `X-Request-Id`),
  with a Node example: constant-time comparison, 5-minute timestamp window, dedupe by request id.
- SECURITY.md: with `--share` and a webhook, comments written by remote reviewers are sent to the configured webhook URL.

## [0.1.2] - 2026-11-12

### Changed
- The `frameback-review` skill now requires handling **each comment as it arrives** (Monitor on `watch --json`: classify, queue or delegate to subagents, set `agent_status`) while the reviewer keeps going; **Process review** only closes the round (integrate, render the next version). `--exit-on review.submitted` is documented as a degraded, non-real-time fallback (SKILL, reference, PROTOCOL, README).
- `frameback watch` on a terminal without `--json` prints a one-line stderr notice that it is a human view and agents must use `--json`. No change when stdout is piped.
- Links point to the renamed gbo-video-method repository.
- Validation error texts (API 400 `error`, CLI and MCP messages) use zod 4 wording, e.g. `body: Invalid input: expected string, received undefined` instead of `body: Required`. The `path: message` format and what is accepted or rejected are unchanged.

### Added
- `frameback open <video> --share [tailscale]`: review from another computer over Tailscale or a private wifi/LAN. Whoever has the printed link can **review** (watch, comment, edit/delete comments and threads, submit, reopen) and nothing else.
  - The link carries a random per-process key; the first visit stores it in an HttpOnly, SameSite=Lax cookie (`Max-Age` = remaining TTL) and redirects to the URL without it. It expires after 12 h (`--share-ttl <hours>`, max 24): then other computers get 401 and a notice is printed on stderr, while localhost keeps working. The cookie is `Lax` (not `Strict`) so the link also works when opened with one click from messaging apps or email (a cross-site navigation); state-changing requests stay protected by the Origin check.
  - `--share` prints ONE recommended link (the Tailscale IP, or the LAN IP without Tailscale; no DNS needed) and lists the other addresses (MagicDNS name, `.local`) as fallbacks. The local "this Mac only" link carries no key.
  - Other computers may only call an explicit allowlist of review routes; everything else (registering a video or any path, `video-info`, `/api/share`, `/api/health`…) is 403. They never see absolute paths (`reviewDir` is left out, error messages are redacted), and their responses are `Cache-Control: no-store`.
  - Only a direct localhost client (loopback socket, loopback `Host`, no `X-Forwarded-For`/`Forwarded`) skips the key, so a local reverse proxy such as `tailscale serve` cannot bypass it.
  - Listens on 127.0.0.1 plus this machine's private addresses (RFC 1918 and 100.64.0.0/10), never `0.0.0.0`; requests arriving on any other local address are refused. An address that disappears later does not stop the server.
  - `--share` prints the Tailscale links first (marked encrypted), then the local network ones (marked "trusted networks only"); `--share tailscale` shares only over Tailscale and fails clearly when Tailscale is not running.
  - 20 failed key attempts per minute from one address answer 429.
  - Without `--share` nothing changes. If a server is already running without `--share` (or with another network mode, or an expired link), `open --share` asks you to restart it; otherwise it prints that server's links.
- Video fingerprint (size, mtime, edge hash) saved when a review is opened. If the file is overwritten under the same name, the UI shows a persistent warning, `/api/reviews/:rid/video-status` reports it, and `frameback open` refuses with a `_v(N+1)` suggestion unless `--force` (recorded as `review.video_adopted`). Optional `video.fingerprint` in `review.json`; reviews without it adopt the current file silently.
- `frameback watch` resumes where it left off: it saves a per-review cursor (`.cursors/<name>.json`, written atomically) and replays only the events after it on restart; `--cursor <name>` keeps independent cursors.

### Security
- Upgrade zod to v4 (4.6.7) to fix GHSA-mrhx-c7xc-m3w5. The remaining advisories (vitest/vite/esbuild) are development-only and do not ship in the package.

## [0.1.1] - 2026-11-09

### Changed

- Docs: install from npm (`npm install -g frameback` / `npx frameback`), badges, and links to
  [gbo-video](https://github.com/guillebecerrao/gbo-video-method), the Claude Code editing skill that integrates Frameback.
- Discarding a typed comment with Esc no longer opens a native browser dialog: press Esc twice.
- The comment filters stay on one row (they scroll sideways on narrow panels).
- The top bar shows "Round N" only after a review was reopened, so a fresh version no longer reads "Round 1".

## [0.1.0] - 2026-11-09

First release.

### Added

- Local review UI: frame-accurate player, comments anchored to a point, a range, a region of the frame or a timeline
  entity (cut, transition, B-roll, caption, word), with a frame snapshot saved per comment.
- Timeline tracks from a `<video>.timeline.json` sidecar or from an `edl.json` plus word-level transcripts.
- File-based review protocol (`review/<stem>/`, schema version 1): one file per comment, append-only event log,
  human and agent fields, threads, soft delete, stale detection.
- Live two-way status: `acknowledged`, `in_progress`, `prepared`, `applied`, `needs_info`, `declined`.
- **Process review** flow and versioned deliverables: comments carry over to the next version for verification,
  remapped to the new cut through source time (exact, clamped or "this moment was cut").
- Resolved comments collapse into a group and are muted on the timeline.
- The reviewer can reopen the latest version if an agent closed or delivered it by mistake.
- CLI: `open`, `watch`, `list`, `show`, `update`, `reply`, `review`, `carry`, `export`, `timeline`, `mcp`,
  `skill install`.
- MCP stdio server with a long-poll `frameback_wait_for_events` tool.
- Claude Code skill `frameback-review`, integration guide, scripted example agent and an end-to-end smoke test.
