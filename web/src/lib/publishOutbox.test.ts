// BL-134: what was confirmed and got no answer. Made-up names only.
import { describe, expect, it, vi } from "vitest";
import type { ProjectPublishResponse, PublicationView, PublishRequest } from "@core/publish";
import { ApiError } from "../api/client";
import { createOutbox } from "./publishOutbox";
import type { Attempt } from "./publishTo";

const attempt = (text: string) => ({ targets: [{ account: "ig", text, options: {} }] }) as unknown as Attempt;
const answer = (o: { ids?: string[]; preparing?: string[]; unreadable?: string[] } = {}) => ({ publications: (o.ids ?? []).map((requestId) => ({ requestId }) as PublicationView), preparing: o.preparing ?? [], unreadable: o.unreadable ?? [] }) as unknown as ProjectPublishResponse;
const cut = () => new ApiError("cut", 0, "network");

describe("the outbox of a piece", () => {
  it("a double press is one request", async () => {
    let done!: (v: string) => void;
    const post = vi.fn((_: PublishRequest) => new Promise<string>((r) => { done = r; }));
    const box = createOutbox(post);
    const both = [box.send(attempt("x"), null), box.send(attempt("x"), null)];
    expect(post).toHaveBeenCalledTimes(1);
    expect(box.open()?.phase).toBe("sending");
    done("ok");
    expect(await Promise.all(both)).toEqual(["ok", "ok"]);
    expect(box.open()).toBeNull();
  });
  it("without an answer it stays in doubt: the same goes again with its requestId, another version does not go", async () => {
    const ids: string[] = [];
    let error: Error | null = cut();
    const box = createOutbox(async (r) => { ids.push(r.requestId); expect(r.confirm).toBe(true); if (error) throw error; return 1; });
    await expect(box.send(attempt("x"), "v01")).rejects.toThrow("cut");
    expect(box.open()).toMatchObject({ phase: "doubt", extra: "v01", requestId: ids[0], reason: null });
    await expect(box.send(attempt("y"), "v02")).rejects.toThrow("not known yet");
    expect(ids).toHaveLength(1);
    error = new ApiError("the final changed", 409, "final_changed"); // says nothing about the first one
    await expect(box.again()).rejects.toThrow("final changed");
    expect(box.open()).toMatchObject({ phase: "doubt", reason: "The final changed." });
    error = null;
    await box.again();
    expect(new Set(ids).size).toBe(1);
    expect(box.open()).toBeNull();
    await box.send(attempt("y"), null);
    expect(ids.at(-1)).not.toBe(ids[0]);
  });
  it("a new confirmation of the same is another one, unless the one before was lost", async () => {
    const ids: string[] = [];
    let error: Error | null = null;
    const box = createOutbox(async (r) => { ids.push(r.requestId); if (error) throw error; return 1; });
    const send = () => box.send(attempt("x"), null).catch(() => {});
    await send(); // received
    error = new ApiError("no", 409, "final_changed");
    await send(); // refused
    error = cut();
    await send();
    box.settle(ids[2], answer({ ids: [ids[2]] }), Date.now()); // it had arrived
    await send();
    expect(new Set(ids).size).toBe(4);
    box.settle(ids[3], answer(), Date.now() + 60_000); // lost: if it shows up later, it must be the same one
    await send();
    expect(ids[4]).toBe(ids[3]);
  });
  it("only a clear refusal of the first try is an answer", async () => {
    const after = async (e: Error) => { const box = createOutbox(async () => { throw e; }); await box.send(attempt("x"), null).catch(() => {}); return box.open()?.phase ?? null; };
    expect(await after(new ApiError("no", 422, "problems"))).toBeNull();
    for (const e of [cut(), new ApiError("bad gateway", 502), new ApiError("no disk", 507, "no_space"), new ApiError("timeout", 408), new SyntaxError("half an answer")]) expect(await after(e), e.message).toBe("doubt");
  });
  it("is lost only when the server has no record of it, is not preparing it, and it had time to arrive", async () => {
    let now = 1000;
    const box = createOutbox(async () => { throw cut(); }, () => now);
    await box.send(attempt("x"), null).catch(() => {});
    const id = box.open()!.requestId;
    const ask = (o: Parameters<typeof answer>[0], askedAt = now) => box.settle(id, answer(o), askedAt).is;
    expect(ask({})).toBe("waiting"); // it may still be on its way
    now = 60_000;
    expect(ask({}, 1500)).toBe("waiting"); // an old answer
    expect(ask({ preparing: [id] })).toBe("preparing");
    expect(ask({ unreadable: ["pub.json"] })).toBe("unreadable");
    expect(box.open()).not.toBeNull();
    expect(ask({ ids: ["other"] })).toBe("lost");
    expect(box.open()).toBeNull();
  });
  it("found by its requestId it arrived, also while it is being sent again", async () => {
    const box = createOutbox(async () => { throw cut(); });
    await box.send(attempt("x"), null).catch(() => {});
    const id = box.open()!.requestId;
    void box.again().catch(() => {});
    expect(box.settle(id, answer(), Date.now() + 60_000).is).toBe("waiting");
    expect(box.settle(id, answer({ ids: [id], unreadable: ["pub.json"] }), Date.now())).toMatchObject({ is: "arrived", publication: { requestId: id } });
    expect(box.open()).toBeNull();
    await Promise.resolve();
    await Promise.resolve();
    expect(box.open()).toBeNull(); // the late error changes nothing
  });
  it("an answer of the server needs no time to arrive", async () => {
    const box = createOutbox(async () => { throw new ApiError("the disk is full", 507, "no_space"); });
    await box.send(attempt("x"), null).catch(() => {});
    expect(box.settle(box.open()!.requestId, answer(), Date.now()).is).toBe("lost");
  });
});
