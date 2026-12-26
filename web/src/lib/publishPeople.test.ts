// BL-143: who is invited or tagged, as a person types it. Made-up names only.
import { describe, expect, it } from "vitest";
import { addPeople, recentPeople, rememberPeople, settlePeople } from "./publishPeople";

describe("addPeople", () => {
  const add = (text: string, list: string[] = [], max = 20) => addPeople(list, text, "instagram", max);
  it("takes them with or without @, as links of the profile, several at once, without repeating", () => {
    for (const t of ["creator.one", "@creator.one", " @Creator.One ", "https://www.instagram.com/creator.one/", "instagram.com/creator.one?igsh=abc", "http://m.instagram.com/@creator.one/#x", "@@creator.one"]) expect(add(t), t).toEqual({ list: ["creator.one"], wrong: [], over: false });
    expect(add("@a_1, b.2\nhttps://instagram.com/c3/ ; @A_1", ["b.2"])).toEqual({ list: ["b.2", "a_1", "c3"], wrong: [], over: false });
    expect(add("  ")).toEqual({ list: [], wrong: [], over: false });
  });
  it("says what is not a user, and keeps the rest", () => {
    const wrong = ["https://www.instagram.com/p/abc/", "https://www.instagram.com/reels/", "https://www.instagram.com/", "instagram.com", "https://www.tiktok.com/@a", "https://instagram.com.evil.example/a", "a..b", ".a", "a.", "ñandú", "me@mail.example", "x".repeat(31), "javascript:alert(1)"];
    expect(add(`ok ${wrong.join(" ")}`)).toEqual({ list: ["ok"], wrong, over: false });
  });
  it("stops at the most the network takes", () => {
    expect(add("c d", ["a", "b"], 3)).toEqual({ list: ["a", "b", "c"], wrong: [], over: true });
    expect(add("a", ["a", "b", "c"], 3)).toEqual({ list: ["a", "b", "c"], wrong: [], over: false });
  });
});

describe("settlePeople", () => {
  const limits = [{ id: "collaborators" as const, max: 3 }, { id: "userTags" as const, max: 20 }];
  it("what is still written when reviewing counts; what is not a user, or does not fit, stays written and is said", () => {
    expect(settlePeople({ collaborators: ["a1"], typed: { collaborators: "@B2", userTags: " " } }, "instagram", limits)).toMatchObject({ people: { collaborators: ["a1", "b2"], typed: { collaborators: "" } }, problems: [] });
    expect(settlePeople({ typed: { userTags: "ok no/way" } }, "instagram", limits)).toMatchObject({ people: { userTags: ["ok"], typed: { userTags: "no/way" } }, problems: [expect.stringContaining("“no/way” is not a user")] });
    const full = { collaborators: ["a1", "b2", "c3"], typed: { collaborators: "d4" } };
    expect(settlePeople(full, "instagram", limits)).toEqual({ people: full, problems: [expect.stringContaining("at most 3")] });
  });
});

describe("the people used before", () => {
  const store = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }; };
  it("the last ones first, each once, apart for each place; what is stored is not trusted", () => {
    const s = store();
    rememberPeople("brand|a|instagram", ["one", "two"], s);
    rememberPeople("brand|a|instagram", ["three", "one"], s);
    expect(recentPeople("brand|a|instagram", s)).toEqual(["three", "one", "two"]);
    expect(recentPeople("brand|b|instagram", s)).toEqual([]);
    rememberPeople("brand|a|instagram", Array.from({ length: 40 }, (_, i) => `p${i}`), s);
    expect(recentPeople("brand|a|instagram", s)).toHaveLength(12);
    for (const bad of ["{", "7", '["<b>", 4, "ok"]']) { s.setItem("frameback.publish.people.x", bad); expect(recentPeople("x", s)).toEqual(bad.includes("ok") ? ["ok"] : []); }
    expect(recentPeople("x", null)).toEqual([]);
    expect(() => rememberPeople("x", ["a"], { ...s, setItem: () => { throw new Error("full"); } })).not.toThrow();
  });
});
