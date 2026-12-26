import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { LockedComposer } from "./Composer";

it("BL-141: on a final already sent the panel offers the same as the notice, “Take it back”; elsewhere, “Add more feedback”", () => {
  const html = (state: "submitted" | "processing" | "closed", final: boolean) => renderToStaticMarkup(createElement(LockedComposer, { state, final, canReopen: true, onReopen: () => {} }));
  for (const state of ["submitted", "processing"] as const) {
    expect(html(state, true)).toContain(">Take it back<");
    expect(html(state, true)).not.toMatch(/add more feedback/i);
    expect(html(state, false)).toContain(">Add more feedback<");
  }
  expect(html("closed", true)).toContain(">Reopen review<");
});

it("EP-009: a removed version offers neither to take it back nor to comment, sent or not, final or not", () => {
  for (const state of ["submitted", "processing", "closed"] as const) for (const final of [true, false]) {
    const h = renderToStaticMarkup(createElement(LockedComposer, { state, final, freed: true, canReopen: false, onReopen: () => {} }));
    expect(h).toContain("read only");
    expect(h).not.toMatch(/<button|take it back|sent to the agent/i);
  }
});
