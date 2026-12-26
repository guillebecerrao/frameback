# Security policy

## Threat model

Frameback is a local tool for a single reviewer.

- By default the server binds to `127.0.0.1` only (see "Share mode" below for the opt-in exception) and rejects requests whose `Host` or `Origin` is not local.
- It serves only the video files you registered (by opening them) and the review data next to them. Other paths are
  refused, and paths are checked against traversal. With a projects root (`frameback serve --root <dir>` or
  `FRAMEBACK_ROOT`, see "Projects root" below) it also lists and serves the files of the projects under that root, to
  the trusted local client and to the owner only.
- The optional script sidecar is read only from `<video stem>.script.json` next to the video (a regular file; a
  symbolic link only if it stays inside the video's folder) or from an explicit `--script` path given by the local
  user, and at most 2 MB. Paths written inside a script (`video.file`) are never opened. Every script string is shown
  as plain text, never as HTML or Markdown.
- Review data is plain files in `review/<stem>/` next to each video, stored with relative paths. There is no telemetry,
  no account and no outbound network access, with two opt-in exceptions: the webhook push (`FRAMEBACK_WEBHOOK_URL`: when
  set, human events are POSTed to the URL you configured, nowhere else) and a publishing connection (see "Publishing to
  social networks": https to the provider's fixed hosts, only once you add a connection).
- Anything that can write to a `review/` folder or call the local server can act as the reviewer or the agent. Do not
  expose the port beyond localhost. In Docker the server listens on `0.0.0.0` inside the container; publish the port on
  `127.0.0.1` only (the provided compose file does). Frameback warns on stderr when `FRAMEBACK_BIND` is not loopback.

## Share mode (`frameback open --share [tailscale]`, `frameback serve --share [tailscale]`)

Opt-in, for reviewing from another computer over Tailscale or a private wifi/LAN. Without `--share` none of this
applies and the server behaves exactly as described above.

Share mode has **two links**, each with its own random key. The reviewer has always been the owner himself (same Mac,
another computer on the network, another computer far away over Tailscale), so the owner link is the main one:

- **YOUR link**, the owner link (printed first, on the stderr of the terminal that started the server, and nowhere
  else): for your own devices;
- the optional **reviewer link** (stdout, also returned by `/api/share?rid=` to the local client): only for sharing a
  review with someone else. **A reviewer sees the delivered cut and never the source recordings** it was made from (the
  only other files that reach them are those the agent attaches to a comment thread). It is issued **for one review** and unlocks only that review (see "Reviewer scope" below).
  `--no-reviewer-link` does not print it at all. `frameback serve --share` has no single review, so it prints only YOUR
  link.

The server knows three principals (EP-006 §9; the matrix is `CAPABILITY_MATRIX` in `src/core/api.ts`, checked by
`mayCall`/`can` in `src/server/capabilities.ts` before every route, default deny):

| Action | trusted local client | owner link | paired device | reviewer link |
|---|---|---|---|---|
| Review (the allowlist below) | yes, every review | yes, every review | yes, every review | only the review(s) the link was issued for |
| Who am I (`/api/me`), previous version (`/media/:rid/previous`) | yes | yes | yes | no |
| Projects, files: list, preview, download; open a project video's review | yes | yes | yes | no |
| Upload to `raw/`, approve as final, adoption plan (read-only) | yes | yes | yes | no |
| Create a folder or a project under the root (BL-067) | yes | yes | yes | no |
| Context notes and uploads, agent requests, publishing package (EP-004/EP-005) | yes | yes | yes | no |
| Publish a final to social networks, see connections, accounts and publications (EP-008) | yes | yes | yes | no |
| Add or remove a publishing connection (its key) | CLI on this Mac only (`frameback publish`); no HTTP route | no | no | no |
| See the variants / post text of a publishing asset review and choose a variant (EP-004) | yes, every review | yes, every review | yes, every review | only the review(s) the link was issued for |
| Apply/undo an adoption, register arbitrary videos, `video-info`, `/api/share`, `/api/health` | yes | no | no | no |
| Pair, list or revoke devices | CLI on this Mac only (`frameback devices`); no HTTP route | no | no | no |
| Delete, move, rename files, run processes | no | no | no | no |

With `serve --live-trial`, opening or playing a live version starts ffmpeg on this computer for the owner (also from a
paired device); see "Live versions" below.

A paired device is the owner principal (same column on purpose): it differs only in how it authenticates (a
persistent, revocable cookie instead of a per-process key), see "Paired devices" below.

### Routes

Every route the server answers, the capability it needs and who gets it (`routeAction` in
`src/server/capabilities.ts`; local = trusted local client, owner = owner link or paired device). A route that is not
in this table is denied to every remote principal (403), and a remote request is also checked against the reviewer
allowlist and scope when it carries only a reviewer key.

| Route | Capability | local | owner | reviewer |
|---|---|---|---|---|
| `GET /api/reviews`, `GET /api/reviews/:rid` and its `video-status`, `timeline`, `waveform`, `events`, `comments`, `script-versions[/…]`, `presence` | `review` | yes | yes | in scope |
| `POST /api/reviews/:rid/comments`, `GET/PATCH/DELETE …/comments/:id`, `POST …/comments/:id/{status,thread,accept-proposal}`, `PUT …/comments/:id/snapshot`, `GET …/comments/:id/attachments/:message/:index/waveform`, `POST /api/reviews/:rid/{submit,reopen}` | `review` | yes | yes | in scope |
| `GET /media/:rid/video`, `/media/:rid/next`, `/media/:rid/snapshots/:file`, `/media/:rid/attachments/…` | `review` | yes | yes | in scope (`next`: stored `nextVideo` only) |
| `GET /media/:rid/asset/<a-z>`, `GET /media/:rid/asset/post`, `POST /api/reviews/:rid/choice` (EP-004) | `review` | yes | yes | in scope |
| `GET /api/reviews/:rid/multicam` (BL-118, PROTOCOL §6.1) | `review` | yes | yes | in scope: the view with no speaker lanes (filmstrip of the cut only) |
| `GET /media/:rid/thumbs/video/:step/:n` (strips of the delivered cut) | `review` | yes | yes | in scope |
| `GET /api/reviews/:rid/multicam/:speaker/waveform`, `GET /media/:rid/multicam/:speaker/(:take\|audio)`, `GET /media/:rid/thumbs/<speaker>.<take>/…` (the source recordings; audio and video files only, for everyone) | `review` (not in the reviewer allowlist) | yes | yes | no |
| `GET /media/:rid/previous`, `GET /api/me` | `review` (not in the reviewer allowlist) | yes | yes | no |
| `GET /api/reviews/:rid/sidecars`, `POST /api/reviews/:rid/sidecars/reload` (BL-119: re-freeze late sidecars, PROTOCOL §8.10) | `review.sidecars` (not in the reviewer allowlist) | yes | yes | no |
| `GET /api/reviews/:rid/changes` (BL-168: reads the previous version) | `review.open` | yes | yes | no |
| `POST /api/reviews/:rid/seen` (BL-123: the owner's first open) | `review.open` | yes | yes | no |
| `POST /api/project/seen` (what the owner saw or settled in the Review list) | `review.open` | yes | yes | no |
| `GET /media/project/thumb` (small pictures of covers) | `files.read` | yes | yes | no |
| `POST /api/project/cover` (BL-105: the video should carry this cover) | `request.create` | yes | yes | no |
| `GET /api/reviews/:rid/reel-usage` (BL-126: names other pieces, PROTOCOL §9.14) | `projects.read` (not in the reviewer allowlist) | yes | yes | no |
| `GET /api/projects`, `GET /api/project`, `GET /api/folders` | `projects.read` | yes | yes | no |
| `POST /api/project/open-review` | `review.open` | yes | yes | no |
| `GET /api/project/files`, `GET /media/project/file` | `files.read` | yes | yes | no |
| `POST /api/project/uploads`, `GET/PUT/DELETE /api/uploads/:id` | `upload.raw` | yes | yes | no |
| `GET /api/reviews/:rid/post-text`, `POST /api/reviews/:rid/post-text` (BL-137: edit the post text, PROTOCOL §10.12) | `post.edit` (not in the reviewer allowlist) | yes | yes | no |
| `POST /api/project/final`, `POST /api/project/final/reopen`, `POST /api/project/final/keep` | `final.approve` | yes | yes | no |
| `GET`, `POST /api/project/cleanup` (EP-009; a POST needs an `Origin`) | `space.manage` | yes | yes | no |
| `GET /api/project/archive`, `…/archive/parts`, `…/archive/copies`; `POST …/archive/{start,resume,cancel}`; `GET`, `POST …/archive/release` (same) | `space.manage` | yes | yes | no |
| `GET /api/archive/disks`; `GET`, `POST /api/archive/folders` (same) | `space.manage` | yes | yes | no |
| `GET /api/project/package`, `GET /media/project/package` (zip of `final/<piece>/`, sanitized names, no symlinks) | `publish.package` | yes | yes | no |
| `GET /api/publish`, `GET /api/publish/accounts`, `GET /api/publish/history.csv`, `GET /api/project/publish/history`, `GET/POST /api/project/publish`, `PUT /api/project/publish/settings`, `POST /api/project/publish/{validate,refresh,cancel,retry,close,metrics,link,unlink}`, `GET /api/project/publish/posts` | `publish.social` | yes | yes | no |
| `POST /api/project/tags` (EP-010: the tags the owner settles; writes only `.frameback/tags.json`) | `review.open` | yes | yes | no |
| `GET /api/board` (EP-010: every project's videos and what they have published), `POST /api/board/metrics` (asks for their numbers) | `publish.social` | yes | yes | no |
| `POST /api/project/context` (notes, links) | `context.write` | yes | yes | no |
| `POST /api/project/requests` / `GET /api/project/requests` | `request.create` / `projects.read` | yes | yes | no |
| `POST /api/project/adopt/plan` | `adopt.plan` | yes | yes | no |
| `POST /api/project/adopt/apply`, `POST /api/project/adopt/undo` | `adopt.apply`, `adopt.undo` | yes | no | no |
| `POST /api/folders` | `folder.create` | yes | yes | no |
| `POST /api/projects` | `project.create` | yes | yes | no |
| `GET /api/live`, `GET /api/live/changes`, `POST /api/live/review`, `GET /media/live/:fp/:viewer/:file` (live versions, only with `serve --live-trial`) | `files.read` | yes | yes | no |
| `GET /live`, `GET /live/app.js` (the live trial page) | `files.read` | yes | yes | no |
| `POST /api/reviews/:rid/options`, `POST /api/reviews/:rid/volumes`, `GET /api/reviews/:rid/tracks/:track/waveform` (live versions) | `review.open` | yes | yes | no |
| `POST /api/reviews`, `POST /api/reviews/:rid/video-info`, `GET /api/share`, `GET /api/health` | local-only functions | yes | no | no |
| `GET /pair?code=` | (pairing link, before any key) | n/a | redeems a code once | n/a |
| Icons and web manifest (below) | public | yes | yes | yes, also without a key |
| The web UI (`GET /`, `/p/…`, `/assets/…`; not `/live`) | `review` | yes | yes | yes (the reviewer UI then calls only its allowlist) |

App icons and the web manifest (`/favicon.svg`, `/favicon-32.png`, `/apple-touch-icon.png`, `/icon-192.png`,
`/icon-512.png`, `/icon.svg`, `/manifest.webmanifest`) are public: answered without a key and never counted as a failed
attempt, because browsers fetch them without cookies. They come from the built UI or from fixed file names in
`$FRAMEBACK_HOME/icon/` (regular PNG/SVG files inside that folder, at most 1 MB); no part of the request becomes a path,
so nothing else under `FRAMEBACK_HOME` (such as `devices.json`) can be served. SVGs carry a sandboxing CSP.

A capability whose route has not shipped yet answers 404 to whoever may call it and 403 to whoever may not. A route the
owner is not explicitly allowed to call (including unknown ones) is 403.

### Projects root (`serve --root`, EP-006)

- The root is given only by the local user (`--root`, `FRAMEBACK_ROOT`); it never travels in a response, an error, a
  log line or a link. Every path in the API is relative to the root (or to a project) and goes through `safeResolve`:
  absolute paths, `..` (also URL-encoded, up to three rounds), NUL and control characters, `\`, empty and `.` segments
  are refused (400); the real path must stay inside the real root **and** inside the project being addressed (a
  symlink that leaves either → 403). Unicode look-alikes (`．．／`, `∕`, overlong `%c0%ae`) are never normalised into
  separators or dots: they are names that do not exist (404).
- Discovery walks at most 5 levels, 20 000 folders and 2 s, never follows symlinks and never enters dot-folders,
  `node_modules` or a project. A manifest over 256 KB is invalid.
- Editing the post text (BL-137) creates one new `_post_vNN.md` next to the newest version (or in
  `publicacion/post/`), and its review folder. The client sends block ids and plain text, never a path or a name to write;
  no symlink is followed; nothing is overwritten (exclusive review folder, then a hard link to the name, or an exclusive create
  on disks without links); 64 KB for the file, no control characters. A reviewer cannot edit, but one who holds the link of the
  previous version can follow it to the edited one, as with any delivered version.
- The server writes only: the post text above, new files in `raw/` (uploads, never overwriting), `final/<piece>/` and `.frameback/`
  (approve as final, under a lock, moving what it replaces to `.previous/`), a new folder or a new project (never
  overwriting an existing name), and, for the trusted local client only, the moves of an adoption (with a log and
  undo). It never deletes, renames or runs anything over the network, with one exception the owner confirms each time: freeing
  space (EP-009) moves files of a project to this Mac's Trash with `/usr/bin/trash`, never deletes them, and only files on a
  list the server made itself (the client sends back its hash, never a path). No symlink is followed. Archiving (EP-009) writes a
  new folder on the disk the owner picked; cancelling it deletes only what that copy wrote there and still is as it left it.
- Files are served with their type only for media, images and small text; `svg`, `html`, `xhtml`, `xml`, `js`, `css`,
  `wasm` and similar are always `application/octet-stream` + `attachment` + `X-Content-Type-Options: nosniff` + a
  `sandbox` CSP, whatever the request asks. Uploads refuse those extensions (allowlist of media, images and documents).
- The version chain (`/media/:rid/next`, the script chain, attachments) looks for a project manifest up to 8 folders
  above a video; with a root configured it never climbs above the root (BL-054), so a `proyecto.json` planted above
  the root cannot pull in a video from outside it.
- Without a root nothing of this applies: no project route answers (404 `no_root`) and Frameback behaves as before.

### Live versions (`serve --root … --live-trial`, BL-167/BL-169)

A live version is a folder of the project that the Mac composes while it plays, running ffmpeg on the files that the
folder's `manifest.json` names. The manifest is treated as data: every path must stay inside its folder (no absolute
paths, `..`, hidden files or symlinks that leave it). Of the manifest's text, only those file paths reach ffmpeg, each
as one argument of a command run without a shell; everything else it contributes to the command and the filter graph is
a number or a choice between words fixed in the code. The composed segments are cached under `FRAMEBACK_HOME` (up to
4 GiB, readable by your user only). Live versions are the owner's: a reviewer link reaches none of their routes and is
not told that one exists.

### Publishing to social networks (EP-008, BL-132)

Optional. Without a connection Frameback asks no provider and opens no connection. Contract: PROTOCOL §10.11.

- **The key** is kept only in `$FRAMEBACK_HOME/publish.json` (0600, in clear: whoever can read your files can read it) or in the
  environment of the server, from which no process that Frameback starts inherits it. If the file or its folder are open to other users of the computer, Frameback corrects
  their permissions (0600 / 0700) and says so; if one of them is a symbolic link it changes nothing and warns, and what it leads to is yours to protect; a write that was cut leaves nothing behind after the next one, or after `disconnect`. A `FRAMEBACK_HOME` inside the
  projects is refused (`~/.frameback` is fine, also with your home folder as the root). It is typed without echo or read from stdin, and refused as an argument. No route answers it;
  connections cannot be changed over HTTP, so not from a phone either. What a provider answers is stripped of the key, in its
  usual encodings and also of any 8 characters in a row of it, before it is cut, stored or shown, and an unexpected error is replaced by a fixed sentence. Tests look for the key
  in every response, log, event and project file. Prefer a key limited to the profiles you use and with an expiry date; `connect` says when yours can do more than needed.
- **A connection is its key, not its name.** Each one has a random id, new when it is made again or its key is replaced. What was
  sent with another key is never asked, retried or cancelled with the new one, and the project asks you to choose again. For
  keys in the environment, `$FRAMEBACK_HOME/publish-env.json` (0600) recognises the same key by a salted hash, not the key.
- **Who publishes.** The owner, also from a paired device or with the owner link. A reviewer link gets 403 on every route and
  learns no connection, account or publication. There is no MCP tool and no CLI command that publishes.
- **Records are signed.** Cancel, retry, "it was not posted", asking the provider and showing a link need a record signed by this
  Frameback: HMAC-SHA256 over the whole record and the real path of its project, with a random secret in
  `$FRAMEBACK_HOME/publish-signature.json` (0600, made on first use; no route answers it and no log has it). A record that was forged, changed,
  copied to another project, or made on another computer is only shown, as "Not made by this Frameback", and still counts as a possible
  duplicate. Moving or renaming the project, or losing the secret, does the same to its own records: what is scheduled is then cancelled at the provider.
- **Only our posts are touched.** Before deleting a post or sending it again, the Zernio adapter requires that Zernio gives it the `externalId`
  of this publication; if it is another, or Zernio does not say, nothing is done.
- **Numbers and linked posts only serve to look (BL-145).** Reading how a post is doing, or listing the posts made elsewhere, sends nothing but ids and changes nothing
  at the provider. What comes back is not trusted: counts must be whole numbers of zero or more, links of their network, texts cleaned. The numbers are kept in
  `$FRAMEBACK_HOME/publish-metrics.json` (0600), with their dates and the ids of posts and accounts: no key, text, link or account name. Linking a post takes its data from the provider, not from the page, and saves a record signed as another kind: it cannot act as a publication.
  For this a key needs *analytics* too; without it everything else works.
- **The history of results (BL-152) only reads, but by itself:** `frameback serve` asks the provider in the background, with no page open, about the posts it signed. It is kept in
  `$FRAMEBACK_HOME/publish-history/` (0600 / 0700), and it does have names: project, piece, connection, account and tags, with dates and numbers. No key, text, link nor
  collaborator's name. The CSV export has all of it, plus the hashtags, for the owner and this computer only: a reviewer gets 403.
- **A retry shows what it sends** (text, options, connection, account, date) before the button that sends it.
- **What is published.** Only the file approved as final, checked by its SHA-256 before and during the upload; never through a
  symlink, never a reopened final, nor one whose review cannot be read to tell. The hash is in the project manifest: it protects against a file that changed by mistake or
  behind your back, not against someone who can write both the file and the manifest.
- **Where it connects (Zernio, BL-133).** Over https to `api.zernio.com`, and to the upload address it answers if its host is
  `*.r2.cloudflarestorage.com`. These are fixed in the code; no setting or variable changes them. Redirects are never followed
  and no proxy is used. The key goes to `api.zernio.com` only, never to the storage. Answers have a limit of time and size (5 MB),
  are validated, and a link is kept and shown only if it is https and of the network it says; the same when a record is read. Any customer of that storage service has an
  address of the same form, so the check does not prove that the bucket is Zernio's: for that Frameback trusts `api.zernio.com`.
- **Your video becomes public before it is published.** Zernio keeps the file at a public address that is not listed but works for
  anyone who has it, also for a post scheduled for later or one that fails. Zernio documents that a file no post uses expires
  after 7 days. Frameback sends neutral file names (`video.mp4`, `cover.jpg`), not yours.
- **What you must confirm yourself.** TikTok requires that the person has seen the preview and consents. Frameback asks for both and
  never fills them in; without them nothing is uploaded.
- **Adapters** are part of the package, in a closed list. Nothing is loaded from a project. The fake one exists only with
  `FRAMEBACK_FAKE_PROVIDER=1`, which prints a warning at start.

Limits you should know:

- **A local process counts as you.** Any program running on this computer, an AI agent included, can call `127.0.0.1` and is the
  trusted local client. Once a connection exists it could therefore publish, as it can already approve a final. Frameback asks
  for an explicit `confirm` and tells agents not to do it, but neither is a barrier: one OK in the page is enough, and there is
  no system confirmation. A process of your user can also read the key from its file, or from the server's environment. This is
  an accepted limit (decided by the product owner, 2026-12-19). If you do not trust what runs on this computer, do not add a
  connection.
- **Archiving writes outside the projects root (EP-009).** It is the one function that does: in a disk and folder the owner picks, only in a new
  folder of its own, never inside the projects root nor into an existing folder. The owner can list folder names (not files, not hidden
  ones) of this Mac's home and of the connected disks; a paired device or owner link can too. Clients see a disk's id and name and
  folders relative to it, never an absolute path; links are not followed. The state and the journal of a copy live in the project, which may come from someone else:
  their names and paths are validated, and files are deleted only inside the folder with the mark of that copy, through plain folders, and when size and date are the
  ones written down. In doubt nothing is deleted, and the page says what is left. Frameback runs `osascript` with a fixed script to read a copy from its disk and not from
  memory; the paths are its arguments, and it drives no other application. A copy is not encrypted: whoever has the disk reads it.
- **The same holds for freeing space (EP-009).** There is no CLI command or MCP tool for it, the owner's OK names what goes, and a
  request without an `Origin` header is refused, so an agent does not do it by mistake. A program that forges the header could:
  it runs as you and could move those files itself. A stolen paired device or owner link can do it too. What goes is in the Trash.
- **A stolen paired device or owner link can publish** until it is revoked or expires, with the connections that already exist.
- **Someone who can write in the project** cannot make a record act, but can delete one (a linked post too), which hides that something was published, and can choose
  another of your connections. The confirmation always names the connection and the accounts: read it.
- **An older version of a record, signed in its day, is still valid** if somebody puts it back. Its content cannot be another, and before a retry the
  provider is asked: if it says that the network went out, is scheduled or on its way, nothing is sent. It is not enough when the provider no longer has the post, only gives
  a failure without proof, or cannot look for a publication whose reference was lost; then a retry that you confirm could publish twice. Zernio can look for it.
- **A copied project** carries its publication records (account names, texts, links), but never a key nor the secret that signs them, so in the copy they are only read. The check against
  publishing twice looks at one project: the same video in two projects can be published twice.
- **In doubt, it waits.** When it cannot be known whether something went out (a cut answer, a failure that the provider cannot prove, another server on the same folder,
  a replaced key), the network stays in `checking` with no retry. Only the owner can say "I looked, it did not go out", and the
  record keeps that it was their decision. If they are wrong, a retry publishes it twice.
- **What left is not under Frameback's control.** A provider may keep the file at a public address, and many posts can only be
  deleted in the network's own app. Disconnecting does not cancel what is already scheduled.

### Running as a service (`frameback service install`, BL-099)

Opt-in and per user: nothing is installed without the command, and it refuses to run as root. It writes one file
(a launchd LaunchAgent in `~/Library/LaunchAgents`, or a `systemd --user` unit) that starts `frameback serve --no-open`
at login and restarts it after a crash; it has no listener of its own.

- **No credential in the logs.** The service sets `FRAMEBACK_SERVICE=1`, so `serve` does not print the owner link, the
  one thing a log should never hold. The log directory is `0700` and the file `0600`, created before the service starts
  (also tightened if it existed). The service is entered with a paired device (`frameback devices pair` from a terminal
  on that computer), as described under "Paired devices".
- **No silent widening.** `--share tailscale` that cannot find Tailscale at start exits, and the service manager retries
  every 15 seconds (launchd `KeepAlive` + `ThrottleInterval`, systemd `Restart=on-failure` + `RestartSec`, with no start
  limit). It never listens on the local network instead. The address set is exactly what `serve --share` documents above;
  the service adds no new route.
- **Detection without the CLI.** If no Tailscale CLI answers with JSON (the app's CLI refuses to start under launchd),
  Frameback takes the 100.64.0.0/10 IPv4 address of a tunnel interface (`utun*`, `tailscale0`). The same range on a
  normal interface (`en0`, `eth0`: carrier-grade NAT) is ignored, and a CLI that reports Tailscale stopped is believed.
  Listening and the Host guard still cover only that address (and the MagicDNS name when the CLI gave it) plus loopback.
- **Scope of the file.** It names `node`, the `frameback` entry point, the projects root, the port and the share mode;
  no secret. `uninstall` removes it and stops the process; it does not read or delete paired devices, projects or logs.
- **Residual risk.** A service stays up while you are logged in, so a stolen paired device keeps working until you
  `frameback devices revoke` it or it expires; the log is not rotated.

### Limits

| What | Limit | Above it |
|---|---|---|
| Comment `body` (create, edit) and thread reply `text`, from any principal over HTTP | 20 000 characters | 400 |
| JSON body: review routes (snapshots travel inline) / open-review / upload, final, adopt, folder routes | 15 MB / 64 KB / 16 KB | 413 |
| Upload chunk / file / open sessions / creations | 8 MiB / `--max-upload-gb` (default 8, max 50) / 4 per principal, 16 in total / 30 per minute | 413 / 413 / 429 / 429 |
| Free space after an upload (counting the other open uploads) / after an approval as final | 2 GiB / 64 MiB | 507 |
| Script sidecar / project manifest / app icon file | 2 MB / 256 KB / 1 MB | ignored or invalid |
| Asset image (variant) / post text / choice body (EP-004) | 40 MB / 64 KB / 4 KB | 413 / 413 or `too_large` / 413 |
| Context note or link list / links per note / URL (BL-068) | 64 KB / 50 / 2 048 characters | 413 / 400 / 400 |
| Agent request text / refs / per paired device (BL-069) | 16 KB / 20 / 30 per hour | 400 `too_large` / 400 / 429 |
| Publishing: JSON body / networks per publication / text or title / connections (BL-132) | 1 MB / 20 / 20 000 characters / 50 | 413 / 400 / 400 / refused |
| Zip entries per package (BL-061) | 256 | 413 |
| Failed key, device or pairing attempts per address | 20 per minute | 429 for the rest of the minute |
| Paired devices / pending pairing links | 20 / 10 | 409 / the oldest link is dropped |

The number of comments and messages per review is not capped: a peer with a reviewer link can still add many
comments, each bounded by the length limit. That is accepted for a bearer link meant for someone you trust; revoke it
by restarting the server.

**Whoever has the reviewer link can review, and nothing else.**

| A person with the link can | A person with the link cannot |
|---|---|
| Open the review the link was issued for and watch its video (including the "next version" the agent delivered and stored in `review.json`) | See, list or open any other review of the server, even one open in the same process (`GET /api/reviews` lists only theirs; every other `rid` answers 404, as if it did not exist) |
| | Register a video or send any file path (`POST /api/reviews` is 403), so no other file on the disk can be read; walk to a newer version by file name (only the agent's stored `nextVideo` is followed) |
| | Reach the source recordings (a speaker's takes, audio, waveform or thumbnails) or learn their file names, the muted stretches, the names of other versions or the project's brands; learn that a live version exists (`nextVideo` naming one is told as `null`) |
| See the timeline, waveform and live events | Call `video-info`, `/api/share`, `/api/health` or any route not in the allowlist (403) |
| Add, edit and delete comments, replies and snapshots; submit and reopen the review | See absolute paths of this machine (`reviewDir` is left out, error messages are redacted) |
| Read the script of the review (sections, text, decisions, directions, animations), the frozen scripts of earlier versions of the same video and the original script, when the agent wrote them | Point Frameback at a script file (`--script`) or re-freeze a script; read a script version outside the review's own chain (404) |
| Comment on the script (anchors are checked against the frozen script: `400 invalid_target`) | Write, change or remove the agent's script change proposal, or the frozen script (only the local agent writes them) |
| Accept the agent's script change proposal while the review is open (`reviewing`, `submitted`, `processing`) | Accept a proposal that changed meanwhile (409) or after the next version is delivered (409) |
| | Keep access after the link expires (12 h by default) or after the process exits |

**Reviewer scope (BL-087).** One server holds many reviews: `serve --root` (the owner opens reviews while browsing the
projects of several clients) and several `frameback open` attaching to one server. A reviewer key therefore unlocks a
set of review ids, never the whole registry:

- The key created with the server (the "primary" reviewer key) belongs to the **first review registered** on it: for
  `frameback open --share <video>` that is the video it was started with. Every other review gets **its own key** the
  first time a link is issued for it (`frameback open --share` attaching asks `/api/share?rid=<rid>`); asking again
  returns the same link. `/api/share` without a registered `rid` returns no link (404 for an unknown `rid`).
- Every review route checks the `rid` against the scope of the reviewer cookies the request carries; a review outside
  it answers `404 unknown review` (the same answer as a review that does not exist). `GET /api/reviews` is filtered; in
  the review bundle, `versions` lists only the current one and those in the scope, and `previous` is `null`.
- `GET /media/:rid/next` by a reviewer follows only a `nextVideo` the local agent stored and that exists (no name-based
  search, nothing written by the request), and only from a review in their scope; the next review then joins the scope
  of the reviewer keys that reached it, and of no other key. Name-based repair (BL-074) stays for the local client and
  the owner.
- Each key has its own cookie: `frameback_key_<id>` for the primary key, `frameback_key_<id>.<grant>` for the others
  (`<grant>` is a public random id). A browser that opens links to two reviews of one server holds both cookies and
  reaches both reviews, and only those. A key presented in another key's cookie, or a cookie with an unknown grant id,
  is ignored.
- The owner and the trusted local client are not scoped.

How it is enforced:

- **Trusted local client.** Only a request whose socket is loopback **and** whose `Host` is `localhost`/`127.0.0.1`/`[::1]`
  **and** that carries no `X-Forwarded-For`/`Forwarded` header skips the key. Anything else, including requests relayed by
  a reverse proxy on this machine (`tailscale serve`, nginx…), is treated as remote.
- **Reviewer key.** A random key per review (192 bits, regenerated on every start) is part of the link and is the only credential:
  `?key=` once (answered with an HttpOnly, SameSite=Lax cookie and a redirect that removes the key from the URL), then
  the cookie. It is `Lax`, not `Strict`: a `Strict` cookie is not sent after a cross-site redirect, so a link opened from
  messaging or email would get 401. State changes (POST/PATCH/PUT/DELETE) stay protected by the foreign-`Origin` check,
  which browsers always send on cross-site writes, and the only remote GET with a side effect (`/media/:rid/next`) never
  takes a path from the peer, and for a reviewer only registers the `nextVideo` the agent already stored. Keys are compared in constant time. The key is printed only on the command's stdout; it is never written to
  `review/`, events or logs.
- **Owner key.** A second random key (192 bits, regenerated on every start, never equal to the reviewer key), with the
  same expiry. It is printed only on the stderr of the terminal that started the server (never on stdout, so tools
  that pass the review link along do not pick it up); it is never part of a review link, of `/api/share`, of any API
  response, of `review/`, events or logs. `frameback open --share` attaching to a running server cannot reprint it.
  Tests assert that the owner key is absent from stdout, `/api/share` and every other response, and that
  `serve --share` prints the owner link on stderr only.
  Opening the owner link answers a small page that sets the `frameback_owner_<id>` cookie (**HttpOnly, SameSite=Strict**,
  `Max-Age` = what is left of the TTL) and moves on to the same URL without the key. It is not a 302 on purpose: a
  `Strict` cookie is not sent on a redirect chain that started on another site (a link tapped in a chat app), so a
  redirect would loop into 401; the page's own refresh is a same-site navigation. An owner link also upgrades a browser
  that holds a reviewer cookie. The owner is still a remote peer: no absolute paths, `no-store`, redacted errors, and a
  request relayed by a local proxy with the owner cookie is the owner, never the trusted local client. For your own
  devices, prefer paired devices (below): they survive restarts and are revocable.
- **Paired devices (BL-065).** `frameback devices pair` runs on this Mac and writes this user's file, so only someone
  logged in here can create a pairing; no HTTP route creates one. It prints a pairing link `/pair?code=…` (code: 256
  bits, **single use, 10 minutes**) on **stderr only**, like the owner link. Opening it answers a small page (same
  reason as the owner link: no 302) that sets `frameback_device` (device token, 256 bits, **HttpOnly, SameSite=Strict,
  Path=/**, `Max-Age` = 7 days; `devices pair --days <n>` or `FRAMEBACK_DEVICE_TTL_DAYS`, max 90; no sliding renewal:
  after the lifetime, pair again). A paired device is the **owner** principal (EP-006 §9), checked before the
  per-process keys, so it keeps working after the share links expire and on every Frameback server of this Mac (any
  port, any restart). That is why its cookie name is one stable name and not per server (BL-084): every server accepts
  the same token, so servers writing it never conflict. Reviewer links and their scope (BL-087) are unchanged; the
  owner link still works.
  - The registry is `$FRAMEBACK_HOME/devices.json` (default `~/.frameback/`, file **0600**, folder 0700), shared by all
    servers of this user. It holds only the **SHA-256** of each device token and pending pairing code, plus name,
    created, last seen and expiry; never a token. It is replaced atomically under a lock file; a code is consumed under
    the lock, so two servers cannot both redeem it. A malformed file means no device is paired (fail closed).
  - `frameback devices list | revoke <id> | revoke --all`. Servers re-check the file (one `stat`) on every request,
    so a revoked device gets 401 on its **next request**, without a restart; its page says "This device was removed;
    pair again" and the cookie is cleared. `revoke --all` also voids unused pairing links.
  - A used, expired or unknown pairing link answers a clear 410 page; at **20 devices** pairing answers **409** (and
    `devices pair` refuses) until one is revoked.
  - Wrong device cookies and wrong pairing codes count as failed attempts for the existing rate limit (20/min per
    address → 429); token and code lookups compare SHA-256 digests in constant time over every entry.
  - **No `Secure` flag**: Frameback serves plain HTTP on the Tailscale/LAN address, and browsers drop `Secure` cookies
    on `http://`. Over Tailscale the transport is encrypted by Tailscale; on a plain LAN the token travels in clear
    like the keys do, so pair devices over `--share tailscale`. The cookie belongs to the address you paired with
    (Tailscale IP or `*.ts.net` name): keep using that one.
  - Losing a device = revoke it. Anyone who copies the cookie is the owner until it expires or is revoked (bearer
    credential, like the keys).
- **Agent requests never run anything (EP-005 R5, PROTOCOL §11).** `POST /api/project/requests` (owner and local
  only) writes one immutable file `contexto/pedidos/<iso>_<kind>.md` with a server-generated header and the user's text
  (≤ 16 KB, no control characters); `refs` must exist inside the project with no symlink or hidden segment; ≤ 30 per
  hour per paired device. No route starts, signals or schedules a process (tested: the module imports no process
  APIs); the human opens the agent session himself. The text is untrusted data for the agent (documented in §11).
  The status sidecar is written by the agent and only read by the server (size-capped, no symlinks).
- **Cookie names are per server (BL-084).** Cookies ignore ports, so the names carry a random per-process id:
  `frameback_key_<id>` (reviewer) and `frameback_owner_<id>` (owner). Two servers on one host (`:4748`, `:4749`) keep
  separate cookies and no longer overwrite each other. A cookie with another name (another server, or an earlier run of
  this one) is ignored: not cleared, not counted as a failed attempt. The id is public and not a secret; it is random
  rather than the port because a published container port or a proxy can put two servers on the same inner port.
- **Keys are not interchangeable.** The reviewer key works only in `frameback_key_<id>`, the owner key only in
  `frameback_owner_<id>`. An owner cookie with this server's name that does not match (forged) counts as a failed
  attempt and is cleared; if the request also carries a valid reviewer cookie it continues as the reviewer, never as
  the owner. All key comparisons are constant time over SHA-256 digests (neither content nor length leaks).
- **Allowlist.** Reviewer requests may only reach the review routes listed in `src/server/share.ts` (`remoteAllowed`);
  everything else is 403. Express matches routes case-insensitively, so `/API/…` and `/Media/…` paths are classified
  as API paths too (and denied unless they match the allowlist exactly), never as a web UI GET. `GET /media/:rid/next` is allowed because it registers the path the local agent wrote in
  `review.json`, never a path sent by the peer. The allowlist says which routes; the reviewer scope above says which
  reviews.
- **Expiry.** Both keys stop working after 12 hours (`--share-ttl <hours>`, max 24); then remote requests get 401 and a
  notice is printed on stderr. The local UI keeps working. A new run makes new links; keys of an earlier run are worthless. The cookies' `Max-Age` matches.
- **Interfaces.** The server listens on 127.0.0.1 plus this machine's private addresses only (RFC 1918 and
  100.64.0.0/10, Tailscale's range), never on `0.0.0.0` or a public address, and refuses requests that arrive on any other
  local address. `--share tailscale` listens only on loopback and the Tailscale addresses. Plain `--share` (local
  network) listens on **every** private address of this machine, and that includes virtual machine, container and VPN
  bridges (a Mac with Docker or a VM can have several `192.168.x` interfaces): every device on those networks can reach
  the port, key still required. On start it prints those addresses and recommends `--share tailscale` (BL-054). The
  default of `--share` stays "Tailscale and the local network" because reviewing on the home wifi without Tailscale is
  a supported use; prefer `--share tailscale` whenever Tailscale is available.
- **Host and Origin.** The `Host` guard accepts loopback plus this machine's own names/addresses for the selected mode;
  any other `Host` is rejected (DNS rebinding). `Origin` must match `Host`.
- **Brute force.** 20 failed key attempts (keys, device cookies, pairing codes) per minute from one address answer 429 for the rest of that minute. Wrong
  owner keys (in the link or in the cookie) count the same as wrong reviewer keys, and a limited address cannot use
  either key, even a right one, until the minute is over.
- **CSRF.** Writes from both principals keep the foreign-`Origin` check (403); the owner cookie is also `Strict`.
  Redirects after a key never point to another host (a path normalised to `//host` is collapsed to `/host`).
- Remote responses are sent with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`. Warnings returned to a
  remote caller (`open-review`) are redacted like errors, and warnings never carry the text of a file-system error (only
  its code, e.g. `EACCES`), since Node puts the absolute path in that text.
- **Hidden files ignore case.** `review/`, `*.script.json`, `*.timeline.json`, `*.part` and dot-files are compared in
  lowercase and NFC, because APFS opens `REVIEW/` or `x.SCRIPT.JSON` as the same file.
- **File previews and parent folders.** A preview resolves the path (realpath, confined to the project), opens it with
  `O_NOFOLLOW`, and then checks again that the path still resolves to the same place inside the project with the same
  device and inode as what was opened (on Linux also the descriptor's own path). Someone who can write inside the
  project and swaps a parent folder for a symlink and back again inside that short window is not detected (Node has no
  `openat`); uploads re-check that `raw/` is a plain folder before each chunk and before the final `link`/`rename`, with
  the same residual window. Both need local write access to the project (same family as H5).
- **A linked `review/` folder.** The review of a video file is written to the `review/` folder next to it, and a symlink
  there is followed, so you can keep reviews on another disk. Someone who can write inside the project can point it at
  another folder of yours. Opening a live version refuses a link that leaves its project.
- **Upload free space** counts every open upload on the same disk: at least 2 GiB must stay free after this upload and
  what the other open ones still have to write.

- **Publishing assets (EP-004, reviewed in BL-063).** Variants and the post text are addressed by letter / `post`, never
  by a path: the files come from the review manifest and are confined to the project (`safeResolve`, `O_NOFOLLOW`,
  re-checked after open). An image is served only when its extension is `jpg|jpeg|png|webp` **and** its first bytes are
  that format (an svg or html disguised as `.jpg`, jpeg bytes in a `.png`, RIFF/WAVE as `.webp` → 415). A polyglot that
  starts like a real JPEG (HTML after the marker) is served only as `image/jpeg` with `nosniff` and a `sandbox` CSP, so a
  browser never runs it. The server never decodes pixels: it reads the header for the size (a PNG claiming 100 000 ×
  100 000 pixels is answered at once); decoding happens in the viewer's browser, bounded by the 40 MB limit. The post
  text is `text/plain` and shown as text, never Markdown or HTML. Choosing a variant is a reviewer action (allowlisted,
  scoped; foreign `Origin` 403); the choice can steer which variant the owner approves, never approve it.
- **Publishing package.** Only regular files of `final/<piece>/` (no symlink anywhere, no dot-files), opened before the
  first byte is sent; names in the zip are bare `[A-Za-z0-9._-]` (zip slip impossible); streamed with backpressure;
  `HEAD` answers the exact length; `Range` is ignored (always the whole archive). Owner and local only. A hard link
  planted in `final/` by someone with local write access is served like any file there (same family as L4).
- **FIFOs and other special files (BL-063).** Files that can be served or read for a remote request are opened with
  `O_NONBLOCK` and refused unless `fstat` says regular file, and a manifest that is not a regular file is invalid, so a
  named pipe planted in a project (local write access) cannot hang the server's I/O threads.
- **Terminal and agent output (BL-063).** Text written by a reviewer (comment bodies, replies, quotes) is printed by
  `frameback watch --text`, `show`, `list` and `export` (and the MCP Markdown export) with every C0/C1 control character
  other than TAB and LF and the bidi overrides shown as visible `\u001b`-style escapes: no ESC/OSC sequences (clipboard,
  title, hidden text), no carriage-return overwrites. JSON outputs keep the exact text (escaped by JSON). Context notes
  refuse control characters (TAB, LF, CR kept); folder names refuse C1 controls and U+2028/U+2029.
- **Agent request files (BL-069, BL-063).** The header is the first `---` block, written by the server; the user's text
  stands between two `frameback-text <textFence>` lines whose 16-hex fence is random per file and listed in the header,
  so a `---` block, YAML or a copied header inside the text cannot pass for header fields (PROTOCOL §11.1). Header values
  never contain a raw line break (C1/NEL/U+2028/U+2029 escaped).

- **Webhook.** With `--share` and a webhook configured, comments, replies and submits written by the remote reviewer
  are human events, so their text is POSTed to the configured `FRAMEBACK_WEBHOOK_URL` like local ones. That includes
  the quoted script text of a script comment (`target.quote`) and, when a proposal is accepted, its `before`/`after`,
  each cut to 280 characters.
- **Script.** The script travels in the review bundle: it is visible to anyone with the link, like the video. Do not
  put in it what the reviewer must not read. The startup notice of `--share` says so.
- **Bind.** `--share` refuses to start when `FRAMEBACK_BIND` is not loopback: its key-gated listeners cannot coexist
  with an unauthenticated main listener reachable from other machines (e.g. inside the container).

Transport: Tailscale traffic is encrypted end to end by Tailscale. Local network links are plain HTTP: anyone on the same
wifi can read the key and the video. Use them only on a network you trust (home/office), and `--share tailscale` anywhere
else.

Out of scope: HTTPS, accounts, exposure to the open internet, a peer who already has a link (both are bearer
credentials: treat them like passwords; the owner link is the stronger one and is for your own devices only), and IPv6
link-local addresses.

## Reporting a vulnerability

Please report privately, not in a public issue: use GitHub private vulnerability reporting on the repository
(Security tab, "Report a vulnerability"), or email
[hello@guillebecerrao.cl](mailto:hello@guillebecerrao.cl). Include the Frameback and Node versions and steps to reproduce. Expect a
first reply within a few days.
