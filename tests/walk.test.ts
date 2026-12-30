import { describe, expect, it } from "vitest";
import { detectTrapLoop, hasMeaningfulStyleDiff, type FocusStyleSnapshot } from "../src/checks/walk.js";

const base: FocusStyleSnapshot = {
  outlineStyle: "none", outlineWidth: "0px", outlineColor: "rgb(0, 0, 0)", boxShadow: "none",
  borderColor: "rgb(0, 0, 0)", borderWidth: "1px", backgroundColor: "rgb(255, 255, 255)", textDecorationLine: "none",
};

describe("detectTrapLoop", () => {
  it("finds a two-button loop", () => {
    expect(detectTrapLoop(["#x", "#a", "#b", "#a", "#b", "#a", "#b"], 3))
      .toEqual({ loopSelectors: ["#a", "#b"], loopLength: 2 });
  });

  it("finds a self-trap", () => {
    expect(detectTrapLoop(["#a", "#a", "#a"], 3)).toEqual({ loopSelectors: ["#a"], loopLength: 1 });
  });

  it("ignores traces that do not repeat enough or pass through the page", () => {
    expect(detectTrapLoop(["#a", "#b", "#c", "#d", "#e"], 3)).toBeNull();
    expect(detectTrapLoop(["#a", "#b", "#a", "#b"], 3)).toBeNull();
    expect(detectTrapLoop(["#a", "body", "#a", "body", "#a", "body"], 3)).toBeNull();
  });
});

describe("hasMeaningfulStyleDiff", () => {
  it("is false without a change", () => {
    expect(hasMeaningfulStyleDiff(base, { ...base })).toBe(false);
  });

  it.each<Partial<FocusStyleSnapshot>>([
    { boxShadow: "0 0 0 2px blue" },
    { outlineStyle: "solid", outlineWidth: "2px", outlineColor: "rgb(0, 0, 255)" },
    { borderColor: "rgb(0, 0, 255)" },
  ])("is true for %o", (change) => {
    expect(hasMeaningfulStyleDiff(base, { ...base, ...change })).toBe(true);
  });

  it("is false for a transparent outline", () => {
    const outline = { outlineStyle: "solid", outlineWidth: "2px", outlineColor: "transparent" };
    expect(hasMeaningfulStyleDiff(base, { ...base, ...outline })).toBe(false);
  });
});
