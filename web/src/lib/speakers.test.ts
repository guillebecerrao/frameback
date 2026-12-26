import { describe, expect, it } from "vitest";
import type { Timeline } from "@core/schema";
import { SPEAKER_COLORS, SPEAKER_COLOR_KEYS, speakerStyles } from "./speakers";
import { speakersOf } from "./transcript-view";

const word = (i: number, speaker: string) => ({ id: `word:${i}`, type: "word", start: i, end: i + 0.5, label: "w", meta: { speaker } });
const timeline = (extra: Record<string, unknown> = {}, speakers = ["guest", "host", "guest"]): Timeline => ({
  schemaVersion: 1,
  duration: 10,
  tracks: [{ id: "words", label: "Words", kind: "segments", items: speakers.map((s, i) => word(i, s)) }],
  ...extra,
} as Timeline);

describe("speaker label and colour (one source for the transcript and the lanes)", () => {
  it("without any map: the raw id and the palette in order of first appearance", () => {
    const s = speakerStyles(timeline());
    expect([...s.values()].map((x) => [x.key, x.label, x.color])).toEqual([["guest", "guest", SPEAKER_COLORS[0]], ["host", "host", SPEAKER_COLORS[1]]]);
  });

  it("multicam label and colour key apply when the top-level map has none", () => {
    const s = speakerStyles(timeline({ multicam: { speakers: [{ id: "host", label: "Host Full Name", color: "orange" }, { id: "screen", label: "Screen share", kind: "screen" }] } }));
    expect(s.get("host")).toEqual({ key: "host", label: "Host Full Name", color: SPEAKER_COLOR_KEYS.orange });
    expect(s.get("guest")?.color).toBe(SPEAKER_COLORS[0]);
    expect(s.get("screen")).toMatchObject({ label: "Screen share", color: SPEAKER_COLORS[2] }); // never speaks: after the words
  });

  it("the top-level `speakers` map wins over multicam, field by field", () => {
    const s = speakerStyles(timeline({
      speakers: { host: { label: "Host (map)" }, guest: { label: "Guest (map)", color: "green" } },
      multicam: { speakers: [{ id: "host", label: "Host (multicam)", color: "orange" }, { id: "guest", label: "Guest (multicam)", color: "red" }] },
    }));
    expect(s.get("host")).toMatchObject({ label: "Host (map)", color: SPEAKER_COLOR_KEYS.orange });
    expect(s.get("guest")).toMatchObject({ label: "Guest (map)", color: SPEAKER_COLOR_KEYS.green });
  });

  it("an older sidecar with display names in meta.speaker still matches its multicam lane (by label or track)", () => {
    const s = speakerStyles(timeline({ multicam: { speakers: [
      { id: "host", label: "Host Person", color: "blue" },
      { id: "guest", label: "G", track: "speaker-guest", color: "pink" },
    ] } }, ["Host Person", "Guest", "Host Person"]));
    expect(s.get("Host Person")).toBe(s.get("host")); // the lane finds the transcript's style by its own id
    expect(s.get("host")?.color).toBe(SPEAKER_COLOR_KEYS.blue);
    expect(s.get("Guest")).toBe(s.get("guest"));
    expect(s.get("guest")).toMatchObject({ label: "G", color: SPEAKER_COLOR_KEYS.pink });
  });

  it("a key named like an Object property is still a plain speaker", () => {
    const s = speakerStyles(timeline({}, ["constructor", "__proto__"]));
    expect(s.get("constructor")?.label).toBe("constructor");
    expect(s.get("__proto__")?.label).toBe("__proto__");
  });

  it("the transcript turns and the multicam lanes show the same name and colour", () => {
    const cases: Timeline[] = [
      timeline({ multicam: { speakers: [{ id: "host", label: "Host Full Name", color: "orange" }, { id: "guest", label: "Guest Full Name" }] } }),
      timeline({ speakers: { guest: { label: "Guest (map)", color: "teal" } }, multicam: { speakers: [{ id: "host", label: "H", color: "red" }, { id: "guest", label: "G", color: "blue" }] } }),
      timeline({ multicam: { speakers: [{ id: "host", label: "Host Person" }, { id: "guest", label: "Guest" }] } }, ["Guest", "Host Person"]),
    ];
    for (const tl of cases) {
      const lanes = speakerStyles(tl); // what DesktopMulticamLanes / PhoneMulticamLanes read, by multicam id
      for (const turn of speakersOf(tl)) {
        const laneId = tl.multicam!.speakers.find((s) => lanes.get(s.id) === lanes.get(turn.key))!.id;
        expect({ label: lanes.get(laneId)!.label, color: lanes.get(laneId)!.color }).toEqual({ label: turn.label, color: turn.color });
      }
    }
  });
});
