/** EP-010 (BL-149): tags proposed by the agent and settled by the owner. */
import { describe, expect, it } from "vitest";
import { cleanTag, cleanTags, mergeTags, parseTags, unifyTags } from "./tags.js";

it("values: short text, each one once whatever its case, accents or spaces", () => {
  expect(cleanTags(["Edición", "edicion", "  AI   agents ", "", 3, "x".repeat(41), "a\nb", "\u202eevil"])).toEqual(["Edición", "AI agents", "a b"]);
  expect(cleanTag("ñandú")).toBe("ñandú");
  expect(cleanTags(Array.from({ length: 20 }, (_, i) => `t${i}`))).toHaveLength(8);
});

it("what is not the contract is no proposal", () => {
  for (const v of [null, [], "x", { topic: "ai" }, { other: ["x"] }]) expect(parseTags(v)).toEqual({});
  expect(parseTags({ topic: ["ai"], style: [] })).toEqual({ topic: ["ai"], style: [] });
});

describe("the owner wins field by field", () => {
  it("settled stays, the rest is proposed", () => {
    expect(mergeTags({ topic: ["ai"], format: ["talk"] }, { topic: ["editing"] })).toEqual({ topic: { values: ["editing"], by: "owner" }, format: { values: ["talk"], by: "agent" }, style: { values: [], by: null } });
  });
  it("settled as none is not proposed again", () => expect(mergeTags({ topic: ["ai"] }, { topic: [] }).topic).toEqual({ values: [], by: "owner" }));
});

it("one spelling everywhere: the owner's, then the most used; suggestions by use", () => {
  const { tags, values } = unifyTags([
    mergeTags({ topic: ["edicion", "ia"] }, {}), mergeTags({ topic: ["edicion"] }, {}), mergeTags({}, { topic: ["Edición"] }), mergeTags({ topic: ["IA"] }, {}), mergeTags({ topic: ["IA"] }, {}),
  ]);
  expect(tags.map((t) => t.topic.values)).toEqual([["Edición", "IA"], ["Edición"], ["Edición"], ["IA"], ["IA"]]);
  expect(values.topic).toEqual(["Edición", "IA"]);
});
