import { describe, expect, it } from "vitest";
import { shouldHoldQueueOnStartup } from "../src/main/startupGuard";

describe("startup queue guard", () => {
  it("holds persisted work by default", () => {
    expect(shouldHoldQueueOnStartup(undefined, false)).toBe(true);
  });

  it("only resumes when explicitly set to 0", () => {
    expect(shouldHoldQueueOnStartup("0", false)).toBe(false);
    expect(shouldHoldQueueOnStartup("1", false)).toBe(true);
  });

  it("does not hold the isolated test harness", () => {
    expect(shouldHoldQueueOnStartup(undefined, true)).toBe(false);
  });
});
