# Proposal: multicam lanes in the timeline sidecar (for producers such as gbo-video)

Status: proposed by Frameback (BL-118). Normative text: [PROTOCOL §6.1](../PROTOCOL.md#61-multicam--one-lane-per-speaker-bl-118-optional-additive).

## Why

For a conversation recorded with one camera per person (several files per person after reconnects, plus a screen
share), Frameback today shows a single Audio lane with the mix of the deliverable. With a little more data in the
`.timeline.json` it shows one lane per speaker (their video thumbnails at deliverable time, the gaps where they were not
recorded, their own waveform) under a filmstrip of the deliverable.

## What you already write (unchanged)

- `cuts` with `source { name, start, end }` on the recording clock;
- `speaker-<person>` tracks, `layout`, `words` with `meta.speaker`.

## What to add: one top-level field

```jsonc
"multicam": {
  "clock": "session",                         // the source.name your cuts use (optional if there is only one)
  "speakers": [
    { "id": "host", "label": "Host", "color": "blue", "track": "speaker-host",
      "video": [ { "file": "raw/host_take-1.mp4", "at": 0 },
                 { "file": "raw/host_take-2.mp4", "at": 1838.2 } ],
      "audio": { "file": "edit/audio/host_master.wav", "at": 0, "peaks": { "rate": 20, "data": [ /* … */ ] } } },
    { "id": "guest", "label": "Guest", "color": "orange", "track": "speaker-guest",
      "video": [ { "file": "raw/guest_take-1.mp4", "at": -2.4 } ],
      "audio": { "file": "edit/audio/guest_master.wav", "at": 0 } },
    { "id": "screen", "label": "Screen share", "kind": "screen", "owner": "guest",
      "video": [ { "file": "raw/screen-share.mp4", "at": 795.0 } ] }
  ]
}
```

- `at` = where the file's time 0 sits on the recording clock (the clock of your cuts' `source` times). You already know
  it: it is the offset you use to align each take to the session. Frameback maps it through the cuts, so reconnect
  gaps and cuts to the other person come out right with no extra work on your side.
- `file` is relative to the project folder (no absolute paths, no `..`).
- `audio`: the per-person master track on the session clock. Send `peaks: { rate: 20, data: [0..1, …] }`: `rate` is
  peaks per second of **file time** (`data[i]` covers file seconds `[i/20, (i+1)/20)`), placed through the same `at`.
  With `peaks` Frameback never decodes the master; keep `file` too so the isolated audio can be played. The arrays may
  also live in a JSON file: `peaks: { rate: 20, file: "edit/audio/host.peaks.json" }` (an array, or `{ "data": [...] }`).
- Takes may cover only part of the clock. The stretch between two takes is an empty gap in that person's video lane (the
  audio keeps coming from the master); a declared take that no cut uses is harmless.
- The screen share is its own lane: `"kind": "screen"`, with an optional informative `"owner": "<speaker id>"`.
- `id` reuses the slug of your `speaker-<id>` track (`track` defaults to it); `label` is the full name.
- One id per person everywhere (PROTOCOL §6 "Speakers"): write that same slug in the words' `meta.speaker` (today it
  carries the display name; Frameback still matches it to the lane whose `label` equals it, so nothing breaks, but the id
  is the contract). Names and colours shown by the transcript and the lanes are resolved once: the top-level
  `speakers: { "<id>": { label, color } }` map if you send it, else the multicam `label` / `color`, else the id and a
  default palette. Sending `label` and `color` in `multicam` is enough; the top-level map is only needed for people
  without a lane.
- Every cut needs `source` on the clock (any cut `type`, `range` or `cut`): without cut times a take with `at` cannot
  be placed and its lane says so ("Can't place this take: the producer gave no cut times").
- When a file is not on the cuts' clock, use `segments: [{ outStart, outEnd, srcStart }]` (deliverable seconds → file
  seconds) instead of `at`.
- Optional per ref: `duration` (file seconds; saves a probe), `clock` (another clock for that ref).
- Colour keys: `blue`, `orange`, `green`, `purple`, `pink`, `teal`, `yellow`, `red`.

## Compatibility

Additive and optional: schema version stays 1. Without `multicam` the timeline looks as today; an invalid `multicam` is
dropped with a warning and the rest of the sidecar still loads. Older Frameback versions ignore the field.

## Answers from the producer (2026-12-18)

1. One clock per project (the reference recording, the cuts' `source.name`); every take carries `at`.
2. Precomputed `peaks` at 20/s (masters are large), `file` kept for later playback.
3. The screen share is its own lane (`kind: "screen"`, optional `owner`).
4. Ids reuse the `speaker-<id>` slugs; labels are full names.
