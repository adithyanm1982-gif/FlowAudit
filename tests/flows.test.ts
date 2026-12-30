import { describe, expect, it } from "vitest";
import { classifyStatusUpdate, isLiveRole, type StatusMutationRecord } from "../src/checks/flows.js";

const base: StatusMutationRecord = {
  text: "Saved!", targetSelector: "#good-live-region", liveRegionRole: "status", ariaLive: null,
  regionWasPreExisting: true, regionInsertedAt: null, mutationAt: 1000,
  focusMovedIntoTarget: false, isHidden: false,
};
const classify = (patch: Partial<StatusMutationRecord> = {}) => classifyStatusUpdate({ ...base, ...patch });

describe("isLiveRole", () => {
  it("accepts live roles and politeness values", () => {
    for (const role of ["status", "alert", "log"]) expect(isLiveRole(role, null)).toBe(true);
    for (const live of ["polite", "assertive"]) expect(isLiveRole(null, live)).toBe(true);
  });

  it("rejects off, null and unrelated roles", () => {
    expect(isLiveRole("status", "off")).toBe(false);
    expect(isLiveRole(null, null)).toBe(false);
    expect(isLiveRole("button", null)).toBe(false);
  });
});

describe("classifyStatusUpdate", () => {
  it("flags text without a live ancestor", () => {
    expect(classify({ liveRegionRole: null, regionWasPreExisting: false })).toEqual({ isSilent: true, reason: "no-live-region" });
  });

  it("flags a region inserted with its content", () => {
    const silent = { isSilent: true, reason: "live-region-inserted-with-content" };
    expect(classify({ regionWasPreExisting: false })).toEqual(silent);
    expect(classify({ regionInsertedAt: 900 })).toEqual(silent);
  });

  it("announces updates to an existing status or polite region", () => {
    const announced = { isSilent: false, reason: "announced" };
    expect(classify()).toEqual(announced);
    expect(classify({ liveRegionRole: null, ariaLive: "polite" })).toEqual(announced);
    expect(classify({ regionInsertedAt: 850 })).toEqual(announced);
  });

  it("is not silent for moved focus, hidden or empty text", () => {
    expect(classify({ focusMovedIntoTarget: true })).toEqual({ isSilent: false, reason: "focus-moved" });
    expect(classify({ isHidden: true })).toEqual({ isSilent: false, reason: "hidden" });
    expect(classify({ text: "  " })).toEqual({ isSilent: false, reason: "empty" });
  });
});
