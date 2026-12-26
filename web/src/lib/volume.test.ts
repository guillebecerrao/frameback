import { describe, expect, it } from "vitest";
import { formatDb, volumeSender } from "./volume";

/** A server whose answers are released by hand. */
function server() {
  const sent: string[] = [], applied: string[] = [], failed: string[] = [];
  const pending: { ok: () => void; no: () => void }[] = [];
  const sender = volumeSender<string>({
    send: (track, db) => new Promise((resolve, reject) => {
      sent.push(`${track}=${db}`);
      pending.push({ ok: () => resolve(`${track}=${db}`), no: () => reject(new Error("no")) });
    }),
    apply: (a) => applied.push(a),
    fail: (t) => failed.push(t),
  });
  const answer = async (ok = true) => { const p = pending.shift()!; if (ok) p.ok(); else p.no(); await new Promise((r) => setTimeout(r, 0)); };
  return { sender, sent, applied, failed, answer };
}

describe("track volume", () => {
  it("reads in dB with its sign", () => {
    expect([formatDb(0), formatDb(3), formatDb(-12)]).toEqual(["0 dB", "+3 dB", "-12 dB"]);
  });

  it("keeps one request on the way and sends only the last value asked meanwhile", async () => {
    const s = server();
    s.sender.push("music", -3);
    s.sender.push("music", -6);
    s.sender.push("music", -9);
    expect(s.sent).toEqual(["music=-3"]);
    await s.answer();
    expect(s.sent).toEqual(["music=-3", "music=-9"]);
    expect(s.applied).toEqual([]); // not an answer that is already old
    await s.answer();
    expect(s.applied).toEqual(["music=-9"]);
  });

  it("says a refused value and still ends on the last answer the server gave", async () => {
    const s = server();
    s.sender.push("voice", 2);
    s.sender.push("music", -4);
    await s.answer();
    await s.answer(false);
    expect(s.failed).toEqual(["music"]);
    expect(s.applied).toEqual(["voice=2"]);
    s.sender.push("music", 1);
    s.sender.push("music", 2);
    await s.answer(false); // a newer value waits: nothing to say yet
    await s.answer();
    expect(s.failed).toEqual(["music"]);
    expect(s.applied).toEqual(["voice=2", "music=2"]);
  });
});
