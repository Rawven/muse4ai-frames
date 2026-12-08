import { describe, expect, it } from "vitest";
import { shouldDiscardLeftoverJobsOnStartup } from "../src/main/startupGuard";

describe("startup queue guard", () => {
  it("discards leftover jobs by default", () => {
    expect(shouldDiscardLeftoverJobsOnStartup(undefined, false)).toBe(true);
  });

  it("only reconciles (legacy recover) when explicitly set to 0", () => {
    expect(shouldDiscardLeftoverJobsOnStartup("0", false)).toBe(false);
    expect(shouldDiscardLeftoverJobsOnStartup("1", false)).toBe(true);
  });

  it("does not discard in the isolated test harness", () => {
    expect(shouldDiscardLeftoverJobsOnStartup(undefined, true)).toBe(false);
  });
});
