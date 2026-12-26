import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { settlePeople, type People } from "../lib/publishPeople";
import { PeopleFields } from "./PeopleFields";

const limits = [{ id: "collaborators" as const, max: 3 }, { id: "userTags" as const, max: 20 }];
const draw = (people: People, reviewed: string[]) => renderToStaticMarkup(createElement(PeopleFields, { network: "instagram", limits, people, place: "x", reviewed, onChange: () => {} }));
const inputs = (h: string) => h.split("<input").length - 1;

describe("PeopleFields", () => {
  it("a full field stays while something is written in it, with the reason once", () => {
    const { people, problems } = settlePeople({ typed: { collaborators: "a1 b2 c3 no/way" } }, "instagram", limits);
    expect(people).toMatchObject({ collaborators: ["a1", "b2", "c3"], typed: { collaborators: "no/way" } });
    const h = draw(people, problems);
    expect([inputs(h), h.split("is not a user").length - 1]).toEqual([2, 1]);
    expect(h).toContain('value="no/way"');
    expect(inputs(draw({ ...people, typed: {} }, []))).toBe(1); // full, and nothing left to write
  });
  it("a reason of the last review goes away when what is written changes", () => {
    const { people, problems } = settlePeople({ typed: { userTags: "no/way" } }, "instagram", limits);
    expect(draw(people, problems)).toContain("is not a user");
    expect(draw({ typed: { userTags: "friend" } }, problems)).not.toContain("is not a user");
    expect(draw(people, [])).not.toContain("is not a user"); // nobody asked yet
  });
});
