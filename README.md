# Frameback

[![npm](https://img.shields.io/npm/v/frameback)](https://www.npmjs.com/package/frameback) [![CI](https://github.com/guillebecerrao/frameback/actions/workflows/ci.yml/badge.svg)](https://github.com/guillebecerrao/frameback/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

**Frame-accurate feedback for AI video editing.**

Open the video your AI agent delivered, click on the exact frame, drag a region, select a range or a timeline item,
and write what you want changed. Your agent sees it the moment you send it, prepares the changes while you keep
reviewing, and renders the next version once. 100% local, open source, no accounts.

Created by **Guillermo Becerra (GBO)** · [@guillebecerrao](https://github.com/guillebecerrao) · as the review companion of
[gbo-video](https://github.com/guillebecerrao/gbo-video-method), his open-source agentic video editing skill.
[Source](https://github.com/guillebecerrao/frameback) · [Issues](https://github.com/guillebecerrao/frameback/issues) · [Security](SECURITY.md)

**New in 0.3:** [live versions](#live-versions-trial) (review an edit without rendering it, with checkboxes, audio tracks
and volume), a timeline that folds and shows what changed since the previous version, a dashboard of all your videos,
optional [publishing](#publish-to-social-networks-optional-in-progress) and ways to free disk space. Everything is in the
[changelog](CHANGELOG.md).

## The problem

When an LLM edits video (ffmpeg, Remotion, an EDL), the editing UI disappears, and with it the shared visual context.
Feedback turns into "around 12 seconds, the image on the left looks off", which is slow and ambiguous. It is also
serial: the agent sits idle until you finish watching the whole thing.

Frameback restores the context and removes the wait:

- every comment is anchored to a frame, a region, a time range, or a cut / transition / B-roll / caption / word;
- every comment carries a **snapshot** of the frame with your region drawn on it, so the agent can *see* what you meant;
- every comment is written to disk immediately and streamed to the agent, which works **during** your review;
- the agent replies, asks questions, and reports status (`acknowledged → in progress → prepared → applied`) live.

## How it works

```
 ┌──────────── browser ───────────────────┐        ┌──────── your agent session ─────────┐
 │ player · region tool · timeline tracks │        │ editing skill                       │
 │ comment composer · status · threads    │        │  ├─ watches `frameback watch --json`│
 └──────┬─────────────────────▲───────────┘        │  ├─ or MCP: wait_for_events         │
   REST │                 SSE │                    │  └─ `frameback update <id> …`       │
 ┌──────▼─────────────────────┴───────────┐        └───────▲───────────────┬─────────────┘
 │ frameback server (127.0.0.1)           │◄───────────────┘               │ CLI / MCP
 └──────┬─────────────────────────────────┘  filesystem events (NDJSON)    │
 ┌──────▼──────────────────────────────────────────────────┐◄──────────────┘
 │ <video dir>/review/<stem>/  review.json · comments/*.json│
 │                              events.ndjson · snapshots/  │
 └──────────────────────────────────────────────────────────┘
```

The filesystem is the bus. Any agent that can read a folder can take part; the CLI and the MCP server are
conveniences over the same files. See [`docs/PROTOCOL.md`](docs/PROTOCOL.md).

## Quickstart (60 seconds)

Requires Node 20+. ffmpeg is optional (waveform and video probing); the demo generator needs it.

Install the `frameback` command globally (it is what the agent skill calls from inside your video project):

```sh
npm install -g frameback      # `frameback --version` should now work anywhere
```

Then, from your video's folder:

```sh
frameback open video.mp4      # or, without installing: npx frameback open video.mp4
```

The UI opens in your browser. Press `C` to comment at the playhead. Nothing else to configure.

To hack on Frameback itself, install from a clone instead:

```sh
git clone https://github.com/guillebecerrao/frameback.git
cd frameback
npm install && npm link
```

Try it with synthetic demo footage, from a clone (needs ffmpeg and ffprobe):

```sh
npm run demo        # builds if needed, generates the demo once, opens the review UI on port 4747
node examples/fake-agent.mjs examples/demo/edit/final_demo_v1.mp4   # in another terminal: a scripted agent
```

The URL is printed on start. To use another port: `node dist/cli/index.js open examples/demo/edit/final_demo_v1.mp4 --port 4880`.

## Live versions (trial)

A **live version** is an edit that your computer composes while you watch. Instead of rendering an MP4, the agent writes a
folder, `<name>_vNN.round/`, with a `manifest.json` (which stretches of which recordings, which graphics, which audio
tracks) and Frameback plays it in the same review page. Use it while the edit is still changing, and render once, when you
approve it. Comments, regions, the timeline and the script work as with a video.

It is a trial, off by default: start the server with `--live-trial`. Live versions are yours alone (this computer, your
owner link, your paired devices); a reviewer link never reaches one.

### Try it with synthetic media

In an empty folder (needs ffmpeg):

```sh
# a project folder with one video piece, "yt"
V=2026-01-15_demo_talk/entregas/yt/demo_talk_yt_v01.round
mkdir -p frameback-live && cd frameback-live
mkdir -p $V
echo '{ "schemaVersion": 1, "kind": "frameback.project" }' > 2026-01-15_demo_talk/proyecto.json

# a test-pattern camera, a badge and two tones
ffmpeg -f lavfi -i testsrc2=size=1280x720:rate=30:duration=20 -pix_fmt yuv420p $V/camera.mp4
ffmpeg -f lavfi -i color=c=orange:s=320x90 -frames:v 1 $V/badge.png
ffmpeg -f lavfi -i sine=frequency=440:duration=20 $V/voice.wav
ffmpeg -f lavfi -i sine=frequency=220:duration=20 $V/music.wav

cat > $V/manifest.json <<'JSON'
{
  "version": 1, "duration": 20, "fps": 30, "size": [1280, 720],
  "sources": { "cam": { "path": "camera.mp4" } },
  "layers": [
    { "kind": "video", "source": "cam", "start": 0, "end": 20, "srcStart": 0, "box": [0, 0, 1280, 720] },
    { "kind": "image", "id": "badge", "path": "badge.png", "start": 2, "end": 18, "box": [60, 50, 320, 90], "z": 1, "group": "badge" }
  ],
  "audio": [
    { "id": "voice", "label": "Voice", "path": "voice.wav", "clips": [{ "start": 0, "end": 20, "srcStart": 0 }] },
    { "id": "music", "label": "Music", "path": "music.wav", "clips": [{ "start": 0, "end": 20, "srcStart": 0 }], "gain": [[0, -18]], "group": "music" }
  ],
  "options": [
    { "id": "badge", "label": "Badge", "groups": ["badge"], "default": true },
    { "id": "music", "label": "Music", "groups": ["music"], "default": true }
  ]
}
JSON

frameback serve --root . --live-trial      # leave it running; it opens the browser
```

Then, in a second terminal:

```sh
cd frameback-live
frameback open 2026-01-15_demo_talk/entregas/yt/demo_talk_yt_v01.round
```

`open` attaches to the running server (for a live version it never starts one) and opens the review.

### What you can do with one

- **Checkboxes.** The producer says which layers or tracks you may turn off (here the badge and the music). The change is
  seen and heard at once, at the same moment of the video. Your choice is kept for the next versions and told to the agent.
- **Audio tracks and volume.** Each track has its own lane with its waveform. The button on the lane (`0 dB`) opens a
  slider, from -24 to +12 dB, on top of the levels the producer set. On the phone, choose **Audio** under the timeline.
- **Approve, then render once.** In a project folder, as above, **Approve · request full quality** sends the agent
  `review.final_requested`. It renders the same edit larger, as the next version number, and runs
  `frameback final deliver <render>.mp4` (MCP `frameback_deliver_final`). Frameback checks the montage, length, size and
  the checkboxes, tracks and volumes the render declares, not the picture or the sound: you watch it, then
  **Approve as final**. What the render must carry: [PROTOCOL §9.9.3](docs/PROTOCOL.md).

### Requirements and limits

- Node 20+, and `ffmpeg` and `ffprobe` on your PATH: **6.1 or newer** (tested with 6.1, 7.1 and 9.0). With 5.1 they play,
  with a tiny overlap in the sound where two composed stretches meet.
- Safari or a Chromium browser (Firefox is not tested).
- At most 2 viewers at once; output up to 1920×1080 and 3 hours; 4 video layers on screen at once; 8 audio tracks;
  16 checkboxes.
- A moment plays once it has been composed, so a jump or a change pauses briefly. A busy computer pauses longer.
- Live audio has no loudness normalisation or limiter; those belong to the full-quality render.

The manifest, the options, the audio tracks and the routes: [PROTOCOL §9.14.2 to §9.14.5](docs/PROTOCOL.md).

## Projects and navigation (optional)

Point Frameback at the folder that holds your video projects and browse them, from this Mac or your phone:

```sh
frameback serve --root ~/projects          # or FRAMEBACK_ROOT=~/projects frameback serve
npm run demo:projects && frameback serve --root examples/projects-demo   # from a clone: a synthetic root to try it
```

- **Home** lists the projects under the root (5 levels deep), most recent activity first, with search. A project is a
  folder with a `proyecto.json`, or a legacy one (a brief plus `raw/` or `edit/`), shown as "No template".
- **Dashboard** shows the videos of every project by state: what needs attention, ready to schedule, scheduled and published, with filters by project,
  network and tags (topic, format, editing style: the agent proposes them, you confirm or correct them). Opening it publishes nothing;
  it only asks the provider about what is past its date, to confirm by itself that it went out.
  **Performance** compares the published videos by topic, format, style, project or network: the median per video, with how many videos are behind it.
- Each project has **Review** (its videos and their reviews, by piece), **Publish**, **Files** and **Requests**. Files: list, preview and
  download; upload from the phone into `raw/` (resumable, never overwrites); **Approve as final** copies a version into
  `final/<piece>/` and records it in the manifest (the previous final moves to `.previous/`, nothing is deleted).
- **Free up space** (Publish › a piece with an approved final): shows which earlier versions would go, how much that frees
  and what stays, and one OK moves them to the Mac's Trash. The finals, the version each one came from, comments and
  history always stay, and the review of a removed version still opens. Only you can do it, from the page: there is no command or
  MCP tool for agents. Needs macOS 15 or later.
- **Archive project…** (Files, on a Mac): copies a project to another disk, also from the phone. You choose the disk and folder, and what
  goes (originals, finals, comments and context by default), with the weight of each part. The copy runs in Frameback, can be cancelled, and
  resumes after a disconnection or a restart. Every file is read back from the disk and compared, and a readable `frameback-archive.json` stays
  with the copy. Nothing leaves your Mac until you press **Free up space on this Mac…**, a separate step that reads the copy again
  and tells apart what has no other copy; the space comes back when you empty the Trash. If you archive again, Frameback keeps showing where every earlier copy is. The project stays in the list, marked Archived, with its finals, comments and history.
- **Requests** lists what you asked the agent from Publish or Files (Pending / Taken / Done / Declined), with the
  agent's note and a link to what it delivered. Requests are files in `contexto/pedidos/`, so a session that was not
  listening picks them up next time.
- **Adopt the template** turns a legacy project into the folder template: `frameback adopt <dir>` shows the plan
  (dry-run), `--apply <planHash>` moves (only moves: never renames, deletes or overwrites) and `--undo` reverts it. The
  UI can show the plan; applying it is reserved to this Mac.
- **New project / folder** from the phone creates `YYYY-MM-DD_<topic>_<situation>/` with `raw/`, `contexto/` and a
  manifest.
- Old review links (`/?r=<id>`) still work: a video inside a project opens in its project.

The folder template and naming convention are in [`docs/PROTOCOL.md` §9](docs/PROTOCOL.md). Without a root everything
works as before (`frameback open video.mp4`).

**Security.** The root path never leaves your machine: the API and the UI show only paths relative to it, and every path
is confined to the root and to its project (traversal and symlinks out are refused). Over the network
(`serve --root --share tailscale`) only **YOUR link** (owner, printed on stderr) or a paired device can see the projects,
upload, approve finals and create folders; a **reviewer link** never can, and adopting is local only. HTML and SVG files
are never rendered, only downloaded; comments are limited to 20 000 characters. Details, the full route table and the
limits: [SECURITY.md](SECURITY.md).

## Docker

A `Dockerfile` and `docker-compose.yml` are included (Node 22 + ffmpeg). Point it at the folder with your videos:

```sh
FRAMEBACK_VIDEOS=/path/to/videos docker compose up -d --build
# UI: http://localhost:4747   (open it as localhost, the Host/Origin guard rejects other names)
```

> **Warning: publish the port on `127.0.0.1` only**, as `docker-compose.yml` does (`127.0.0.1:4747:4747`).
> `-p 4747:4747` or `docker run -p 4747:4747` exposes the API to your whole LAN **without authentication**; the
> Host/Origin guard is not authentication. Use `-p 127.0.0.1:4747:4747`.

- The folder is mounted at `/videos`; review data is written next to each video, in `review/<stem>/`, so it survives
  rebuilds. At start the container registers every video it finds in `/videos` (up to 3 levels deep).
- The container runs as the non-root `node` user (uid 1000), so the mounted folder must be writable by it
  (on Linux: `chown -R 1000:1000 /path/to/videos`, or set `user:` in the compose file).
- Register a video added later: `docker exec frameback frameback open /videos/new.mp4 --no-open`.
- To work with projects and [live versions](#live-versions-trial), start the server over the folder instead:
  `docker run -d --name frameback -p 127.0.0.1:4747:4747 -v /path/to/videos:/videos --entrypoint tini <image> -g --
  frameback serve --root /videos --live-trial --no-open`, then `docker exec frameback frameback open <…_vNN.round>`.
- Inside the container the server binds `0.0.0.0` (set by `FRAMEBACK_BIND`; the default stays `127.0.0.1`), because a
  published port cannot reach a loopback-only listener. The compose file publishes it on `127.0.0.1` only. Keep it
  that way: there is no authentication, and the Host/Origin guard stops DNS rebinding, not a client that sends
  `Host: localhost` itself. Frameback prints a warning on stderr whenever the bind address is not loopback.
- An agent on the host reads the same `review/` folder directly, or runs the CLI through `docker exec frameback frameback ...`
  using container paths (`/videos/...`).

## Webhook push (optional)

By default an agent learns about new feedback by watching `events.ndjson` (`frameback watch`, MCP). If you would rather
have Frameback call you, set a webhook; it is **off unless configured**:

| Variable | Meaning |
|----------|---------|
| `FRAMEBACK_WEBHOOK_URL` | `http(s)` URL to POST to. Also available as `frameback open --webhook <url>`. |
| `FRAMEBACK_WEBHOOK_SECRET` | Optional. Signs the body: `X-Webhook-Signature-V2` = hex HMAC-SHA256 of `<X-Webhook-Timestamp>.<body>`. |
| `FRAMEBACK_WEBHOOK_EVENTS` | Comma-separated event types. Default `review.submitted,thread.message`. |
| `FRAMEBACK_WEBHOOK_ROOT` | Optional. Send `reviewDir` relative to this folder (e.g. `/videos` in Docker), so it reads `client-a/review/final_v1` instead of `review/final_v1`. |

Only events written by the **human** are sent, so an agent never triggers itself. Body (`reviewDir` is relative to the video's folder):

```json
{ "event_type": "review.submitted", "review": "final_v1", "commentId": null, "seq": 12,
  "actor": "human", "reviewDir": "review/final_v1", "data": { "counts": { "total": 3 }, "round": 1 } }
```

Delivery is fire and forget with 3 attempts (network errors, 5xx, 408 and 429 are retried; other 4xx are not); a dead endpoint never blocks the UI. Redirects are not followed, so the signed body is only ever sent to the URL you configured. A plain `http://` URL to a non-loopback host prints a warning on stderr at start (payloads and signatures travel unencrypted). `--webhook` only applies to the server that `frameback open` starts: attaching to a running server prints a notice and the flag does nothing.

### Verifying the signature

With a secret set, each request carries `X-Webhook-Timestamp` (Unix seconds), `X-Webhook-Signature-V2` (hex HMAC-SHA256
of `<timestamp>.<raw body>`) and `X-Request-Id` (one per event, the same on every retry). Verify the **raw** body before
parsing it, compare in constant time, reject old timestamps and drop request ids you have already handled:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

const seen = new Set(); // use a store with expiry in production

function verify(headers, rawBody, secret) {
  const ts = headers["x-webhook-timestamp"], sig = headers["x-webhook-signature-v2"] ?? "";
  if (!ts || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false; // older than 5 min
  const expected = createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex");
  const a = Buffer.from(sig, "hex"), b = Buffer.from(expected, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
  const id = headers["x-request-id"];
  if (seen.has(id)) return false; // a retry you already processed
  seen.add(id);
  return true;
}
```

<!-- Screenshot / GIF of the review UI: add docs/media/frameback.gif and embed it here before announcing. -->

## Publish to social networks (optional, in progress)

Frameback is getting a way to publish a piece you approved as final to Instagram (Reels), TikTok and YouTube (Shorts) through
a provider. The first one is [Zernio](https://zernio.com), a paid third-party service where you connect your accounts. Its
adapter follows Zernio's documentation and **has been tried with one real scheduled post so far** (cancel and retry have not). Without a connection nothing
changes: there is no button in the app and nothing leaves your computer.

```sh
frameback publish connect zernio --name my-brand   # asks for the key without showing it, or reads it from stdin
frameback publish list
frameback publish disconnect my-brand
```

`connect` checks the key with a read-only question, shows the accounts it reaches and which ones you must connect again at
Zernio, and recommends a limited key. Make one that reaches only the profiles you use, with the *publishing* and *accounts*
permissions, *analytics* if you want to see how your posts do, and an expiry date. Instagram needs a Business or Creator account. **When you publish, the video and the cover
are uploaded to a public address of Zernio**, and posts on Instagram and TikTok can only be deleted in their own apps.

Then, in **Publish**, a piece whose video is final has **Publish to…**, on the computer and on the phone:

1. Choose the accounts (the project remembers them), now or on a date, and adjust the text of each network. What a network
   obliges you to choose, such as who can watch it on TikTok, is asked and never filled in.
   On Instagram you can also invite up to 3 collaborators and tag people, by user or profile link. A collaborator needs a
   public Business or Creator account and has to accept; if Instagram leaves one out, the piece says who. This browser
   suggests the last ones you used and never chooses them.
2. Check the summary: the video, its cover, where, when, the texts as they go out, and any problem. One OK sends it. The
   same video on the same account again needs its own yes. If the final changes while you do this, Frameback says so, shows
   the new one and asks you to review again.
3. Follow each network in the piece: uploading, scheduled, published with its link, or failed with the reason and a retry for
   that network alone, which first shows what it sends. If the answer was lost it says "Not sure" and never sends it again by itself. If it is the confirmation itself that got no answer, Frameback looks for it by its own
   number and lets you send nothing else of that piece until it can say whether it arrived.

The Review list says it in each row, without opening it: "Scheduled · today 9:00", "Published", "Failed" or "Not sure", and can show
only what is scheduled. What failed or is not sure counts in "Needs you", with its reason, until you settle it. The piece keeps saying which version is published and where, also after you reopen the final; reopening offers to cancel what
is still scheduled. What was published from another computer, or before the project was moved or renamed, is only shown ("Not made by this
Frameback"): cancel it at the provider.

Each published network also shows how it is doing: views, likes, comments, shares, saves and average watch time, the ones that
network gives, with the date of the numbers. The Review list adds up the views of each piece. Frameback asks at most every half hour, and
when you press **Update numbers**; nothing of it is saved in the project. If you posted a piece straight at the provider, **Link a post made
elsewhere** lists the latest posts of your accounts: choose the one of that piece to see its numbers there, and to be warned before
publishing it again. Only you see any of this.

You can have several connections, also of the same provider; each project remembers which one it uses, and asks you to
choose again if you replace its key. Keys stay in
`~/.frameback/publish.json` (0600), or in `FRAMEBACK_PUBLISH_CONNECTION_<NAME>=<provider>:<key>`. Publishing will always be
done by you in the app: no command and no MCP tool does it. Contract: [PROTOCOL §10.11](docs/PROTOCOL.md); limits, worth
reading before you connect anything: [SECURITY.md](SECURITY.md).

## Reach Frameback from your other devices

Editing on one Mac and reviewing on another computer of yours, over [Tailscale](https://tailscale.com) or the same home/office wifi?

```sh
frameback open video.mp4 --share tailscale   # only over Tailscale (encrypted)
frameback open video.mp4 --share             # Tailscale and your private wifi/LAN
frameback serve --root ~/projects --share tailscale   # the projects root, without opening a video first
```

The terminal leads with **YOUR link** (`http://100.x.y.z:4747/?key=…`, the Tailscale IP, or your LAN IP when Tailscale is not
running): open it on your own devices, the same Mac, another computer on your network, or one far away over Tailscale.
It sees the projects root and its files. It goes to stderr only, never to stdout, so tools and agents that pass the
review link along do not pick it up. Below it come alternative addresses for the same link (the `*.ts.net` name,
`studio-mac.local`), to try only if the first does not open. The link marked "this Mac only" has no key and works only on
this computer. With `serve --share` there is no single review, so only YOUR link is printed.

`open --share` then prints, labelled **Optional**, a second **reviewer link** for sharing the review with someone else: whoever
has it can watch, comment and submit the review, and nothing else (they cannot open other files or change the server).
If the agent wrote a script sidecar, they also see it (text, decisions, directions, earlier versions) and can accept the
agent's script proposals. If you will never share it, add `--no-reviewer-link` and it is not printed at all.
Both links expire after 12 hours (`--share-ttl <hours>`, max 24) or when you close the command. Plain wifi traffic is not
encrypted: on a network you do not trust, use `--share tailscale`. See [SECURITY.md](SECURITY.md).

### Pair your phone once (no new link on every restart)

YOUR link changes every time the server starts. For your own phone or other computer, pair it once instead:

```sh
frameback serve --root ~/projects --share tailscale --port 4747   # keep a server running with --share
frameback devices pair --name iPhone                               # on this Mac
```

`devices pair` prints a **pairing link** on stderr (works once, for 10 minutes). Get it to the device (AirDrop, or a
note to yourself) and open it there; the page says "This device is paired". From then on that device opens
`http://<same address>:<port>/` as you for **7 days** (`--days <n>`, or `FRAMEBACK_DEVICE_TTL_DAYS`; max 90), on any
Frameback server of this Mac, also after restarts, with no link. Keep using the same address you paired with, and add it
to the home screen. Then pair again.

```sh
frameback devices list             # id, name, paired, last seen, expires
frameback devices revoke d-1a2b3c4d   # that device gets 401 on its next request
frameback devices revoke --all
```

Devices live in `~/.frameback/devices.json` (or `$FRAMEBACK_HOME`), only as hashes. Up to 20 devices.

### Run as a service

Want Frameback to keep running without a terminal or an open Claude session, so your phone can always reach it? Opt in
with one command (nothing is installed otherwise, and it never needs `sudo`):

```sh
frameback service install --root ~/projects --share tailscale   # [--share tailscale|lan] [--port 4747] [--live-trial]
frameback service status      # installed? running? port, root, where the logs are
frameback service uninstall   # stop it and remove the service file
```

It registers `frameback serve` as a service of **your user**: a launchd LaunchAgent on macOS
(`~/Library/LaunchAgents/dev.frameback.serve.plist`) or a `systemd --user` unit on Linux
(`~/.config/systemd/user/frameback.service`). It starts when you log in and restarts if it stops. The file holds absolute
paths to `node` and to `frameback`, so reinstall after moving or upgrading either (running `install` again updates the
service instead of adding a second one). `--live-trial` lets the service compose live versions; it is kept in the
service file, shown by `status`, and installing again without it turns it off. Other systems get a clear message and nothing is installed.

- **Enter with a paired device.** A service has no terminal, so it does **not** print YOUR link (its logs, `0600` in a
  `0700` folder, never hold a credential). Pair once with `frameback devices pair` (see above) and open Frameback from
  that device.
- **Tailscale not up yet?** With `--share tailscale` the service retries every 15 seconds until Tailscale is running
  (for example right after login). It never falls back to your local network; choose `--share lan` for that.
  Under the service the Tailscale app's CLI may refuse to run, so Frameback also recognises Tailscale by its address
  (100.64.0.0/10 on a tunnel interface such as `utun*` or `tailscale0`); it then has no `*.ts.net` name, only the IP.
- **Logs** are at `~/Library/Logs/Frameback/service.log` (macOS) or `~/.local/state/frameback/service.log` (Linux), and
  are not rotated. `uninstall` leaves them, your paired devices and your projects alone.
- Linux starts it at login; to have it start at boot without logging in, run `loginctl enable-linger $USER`.

### Home-screen icon (and your own)

Frameback has a favicon, an iPhone home-screen icon and a web manifest, so "Add to Home Screen" opens it full screen
with its own icon. To use **your own icon** instead, put any of these files in `~/.frameback/icon/` (or
`$FRAMEBACK_HOME/icon/`); each one you provide replaces the built-in file of the same role, the rest stay as shipped:

| File | Used for |
|------|----------|
| `favicon.svg` (or `icon.svg`) | browser tab; a simplified mark reads best at 16 px |
| `favicon-32.png` | browser tab, PNG fallback |
| `icon-180.png` | iPhone/iPad home screen (`apple-touch-icon`); full-bleed square, iOS rounds the corners |
| `icon-192.png`, `icon-512.png` | manifest icons (Android, desktop installs) |
| `icon.svg` | scalable manifest icon |

No restart needed. Icons are public static files: they are served without a key, also in share mode (browsers fetch
them without cookies), and only these fixed names are ever read from that folder; a file that is not a real PNG/SVG,
is over 1 MB or points outside `icon/` is ignored.

## Ways to anchor a comment

| Anchor | How |
|--------|-----|
| **Point in time** | `C`, or the Comment button, at the playhead |
| **Time range** | `I` / `O` to mark in and out, or drag on the timeline ruler |
| **Region** | `R`, then drag a rectangle on the video (or click for a point). Normalized to the encoded frame, letterbox excluded |
| **Timeline entity** | Click a cut, transition, B-roll, caption or word on the timeline; combine it with a region |

Each comment also has a category (cut, transition, framing, color, motion, audio, caption, b-roll, element, pacing,
other), an optional action (remove, change, add, move, keep, question) and a priority (must, should, nit).

Timeline lanes fold from their name, one by one or by group, and **Fold all** leaves one row per group. When there is a
previous version, the **Changes** lane marks what is different and **Next change** jumps there.

## Use with Claude Code

1. Install the skill (and optionally the MCP server), see below.
2. Ask your agent: *"deliver the video and open it in Frameback"* or *"review this with Frameback"*.
3. Comment in the browser while you watch. The skill starts the Monitor tool itself, so you do not set anything
   up; press **Process review** when you are done and the agent renders the next version.

## The agent loop

1. The agent delivers a video and runs `frameback open <video>`.
2. It listens: **Claude Code** runs `frameback watch <video> --json --actor human,system` with the Monitor tool (one notification per
   comment, handled as it arrives). A background task with `--exit-on review.submitted` is only a degraded fallback
   (no real time: it fires when the round closes).
3. For each comment it looks at the snapshot, then acknowledges, prepares a change against a *staging* edit, or asks a
   question in the thread. You see statuses and replies update live.
4. You press **Process review**. The agent finishes what is left, renders **once** to `…_v2.mp4`, marks comments
   `applied`, and opens the new version. Your previous comments come along as "verify" items. The agent then stops
   its old watch and starts a new `frameback watch <next video> --json`, so your `reopened` comments reach it.

Install the ready-made Claude Code skill and, if you prefer tools over a shell, the MCP server:

```sh
frameback skill install                          # copies skills/frameback-review to ~/.claude/skills
claude mcp add frameback -- frameback mcp
# not on PATH? use the clone directly:
claude mcp add frameback -- node /absolute/path/to/frameback/dist/cli/index.js mcp
```

Editing with [gbo-video](https://github.com/guillebecerrao/gbo-video-method)? It already includes this loop; you only need
the `frameback` command on your PATH.

Not using Claude Code? Point any agent at [`docs/INTEGRATION.md`](docs/INTEGRATION.md) (plain files, CLI, or MCP).
[`examples/fake-agent.mjs`](examples/fake-agent.mjs) is a small scripted agent that shows the whole loop.

## Integrations

- **Any EDL-based pipeline.** If an `edl.json` sits next to the video (`sources`, `ranges`, `broll`, word-level
  transcripts), Frameback derives cuts, transitions, B-roll, captions and words tracks from it. The shape is the
  `video-use` `edl.json` shape, described in [`docs/PROTOCOL.md`](docs/PROTOCOL.md) §6.
- **[gbo-video](https://github.com/guillebecerrao/gbo-video-method).** The Claude Code video editing skill writes the
  timeline sidecar on every render and runs the Frameback review loop out of the box (optional: it works without it).
- **Timeline sidecar.** Emit `<video stem>.timeline.json` for an exact timeline. Spec and converters in
  [`docs/INTEGRATION.md`](docs/INTEGRATION.md).
- **Versioned deliverables.** `final_v1.mp4` → `final_v2.mp4`: comments are carried to the new version for verification.

## Keyboard shortcuts

| Key | Action | Key | Action |
|-----|--------|-----|--------|
| `Space` | Play / pause | `C` | Comment at playhead |
| `←` / `→` | Previous / next frame | `I` / `O` | Set in / out |
| `Shift` + `←` / `→` | Back / forward 1 s | `R` | Region tool |
| `J` / `K` / `L` | Shuttle back / pause / forward | `Ctrl/Cmd` + `Enter` | Send comment |
| `?` | Shortcut help | `Esc` | Cancel |
| `g` then `p` / `d` | Projects / Dashboard | | |

## Privacy

Everything runs on your machine. The server binds to `127.0.0.1`, serves only the videos you opened (and, with
`serve --root`, the projects under that root), and the review data lives in a `review/` folder next to each video. There is no telemetry, no account, and no network access, unless you opt in to the webhook push or to a publishing connection (see above).

## Roadmap

- Remapping of non-cut anchors (B-roll, captions) beyond the primary cuts track, and a manual `--map` override for `carry`
- Side-by-side comparison of two versions
- Audio-only review
- Importers for more NLE formats (FCPXML, OTIO)

## Author

Frameback is built by **Guillermo Becerra (GBO)**, **@guillebecerrao** everywhere:
[GitHub](https://github.com/guillebecerrao) ·
[YouTube](https://www.youtube.com/@guillebecerrao) ·
[X](https://x.com/guillebecerrao) ·
[Instagram](https://www.instagram.com/guillebecerrao) ·
[Facebook](https://www.facebook.com/guillebecerrao) ·
[Builderia](https://builderia.lat)

Contact: [hello@guillebecerrao.cl](mailto:hello@guillebecerrao.cl)

Frameback was built overnight by a team of AI agents with the P60 product framework. The whole build log (backlog,
decisions, reviews, lessons learned) is public: [guillebecerrao/gbo-video-editor](https://github.com/guillebecerrao/gbo-video-editor).

## License

[MIT](LICENSE). Contributions welcome: see [`CONTRIBUTING.md`](CONTRIBUTING.md).

## CLI reference

Run `frameback <command> --help` for every option. Targets (`<target>`) are a video path, a review folder or a
`review.json`.

| Command | Purpose |
|---------|---------|
| `open <video\|live version folder> [--port] [--no-open] [--share [tailscale]] [--share-ttl <h>] [--no-reviewer-link] [--edl] [--timeline] [--script <file> \| --no-script] [--no-carry] [--force]` | Start the UI (or register the video on a running instance) |
| `watch <target> [--since n] [--tail] [--json\|--text] [--exit-on type]` | Stream review events, one per line |
| `list <target> [--agent-status …] [--json]` | List comments; `--json` returns `{lastSeq, review, comments}` |
| `show <target> <id> [--json]` | Show one comment |
| `update <target> <id> --status s [--plan] [--reply] [--applied-in] [--seen-revision n] [--seen-messages n] [--propose-target … --propose-before … --propose-after … \| --proposal-file f \| --clear-proposal] [--json]` | Set agent status, plan and reply; attach a script change proposal |
| `reply <target> <id> "<message>" [--ask] [--attach <path> [--label <text>]]…` | Add an agent message to a comment thread, optionally with files the reviewer previews in Frameback (PROTOCOL §3.2) |
| `reply <target> --general "<message>" [--attach <path>]…` | Open a message of the agent's own (no comment to answer), e.g. to deliver variations |
| `review <target> --state processing\|delivered\|closed [--next-video p]` | Move the review state |
| `review <target> --state reviewing --note "…"` | The agent gives a sent review back: nothing to change |
| `carry <fromVideo> <toVideo>` | Copy comments to the next version for verification; times are remapped through source time using both versions' cuts (`carriedFrom.remap`: `exact`, `clamped` or `lost`) |
| `export <target> [--format md\|json]` | Feedback summary for the agent |
| `timeline <video\|edl> [--json]` | Print the resolved timeline |
| `script <reviewDir> [--json]` / `script --check <file>` | Print the frozen script of a review / validate a script sidecar |
| `check-name <file>... [--json]` | Check names against the naming convention (name only, files need not exist). Exit 0 all valid, 1 some invalid (`code` + `reason` each), 2 usage error; `--json` returns `[{name, ok, parsed?, code?, reason?}]` |
| `serve [--root dir] [--port] [--no-open] [--share [tailscale]] [--share-ttl <h>] [--live-trial]` | Start the server over a projects root, without a video; `--share` prints only YOUR link; `--live-trial` plays [live versions](#live-versions-trial) |
| `final deliver <render> [--json]` | Check a full-quality render against the approved draft or live version and open it for review |
| `service install --root dir [--share tailscale\|lan] [--port n] [--live-trial]` / `service status` / `service uninstall` | Run `serve` as a per-user service that starts at login and restarts (launchd / systemd --user) |
| `devices pair [--name n] [--days n] [--port n] [--network tailscale\|lan]` | Print a one-time pairing link (stderr, 10 min) for one of your devices |
| `devices list [--json]` / `devices revoke <id>\|--all` | List / remove paired devices (removal applies on the next request) |
| `publish connect <provider> --name <connection> [--replace]` / `publish list [--json]` / `publish disconnect <connection>` | Publishing connections (optional); the key is asked for, never an argument |
| `mcp [--root dir]` | Run the MCP server on stdio |
| `skill install [--dest dir]` | Install the Claude Code skill |
