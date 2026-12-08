import { afterEach, describe, expect, it } from "vitest";
import { job, makeHarness, seedAccounts, settle, textJob, type Harness } from "./helpers";

let h: Harness;
afterEach(() => h?.close());

describe("startup discard of leftover jobs", () => {
  it("a leftover queued job ends failed with DISCARDED_ON_STARTUP at init, and the discard is logged with its count", async () => {
    h = makeHarness();
    await seedAccounts(h, ["Cloud"]);
    const [id] = h.coord.createJobs(textJob());
    expect(job(h, id).state).toBe("queued");
    await h.coord.init({ discardLeftoverJobs: true });
    const j = job(h, id);
    expect(j.state).toBe("failed");
    expect(j.errorClass).toBe("DISCARDED_ON_STARTUP");
    expect(j.errorMessage).toBeTruthy();
    expect(j.completedAt).not.toBeNull();
    expect(h.repo.countUnfinished()).toBe(0);
    expect(h.logs.some((l) => l.includes("discarded leftover jobs on startup") && l.includes('"discarded":1'))).toBe(true);
  }, 30_000);

  it("every non-terminal state is discarded, including needs_review and retry_wait", async () => {
    h = makeHarness();
    const [A] = await seedAccounts(h, ["Cloud"]);
    const states = ["preparing", "submitting", "submitted", "generating", "downloading", "download_retry", "retry_wait", "needs_review", "held"] as const;
    const ids = states.map((s) => {
      const [id] = h.coord.createJobs(textJob(`leftover ${s}`));
      h.repo.updateJob(
        id,
        {
          state: s,
          accountId: A,
          ...(s === "submitting" ? { submitIntentAt: h.clock.t } : {}),
          ...(s === "retry_wait" ? { stateUntil: h.clock.t + 60_000 } : {}),
        },
        h.clock.t,
      );
      return id;
    });
    await h.coord.init({ discardLeftoverJobs: true });
    for (const id of ids) {
      expect(job(h, id).state).toBe("failed");
      expect(job(h, id).errorClass).toBe("DISCARDED_ON_STARTUP");
      expect(job(h, id).stateUntil).toBeNull();
    }
    expect(h.repo.countUnfinished()).toBe(0);
  }, 30_000);

  it("a completed job and its asset survive the discard untouched", async () => {
    h = makeHarness();
    await seedAccounts(h, ["Cloud"]);
    const [doneId] = h.coord.createJobs(textJob("done"));
    h.repo.updateJob(doneId, { state: "completed", completedAt: h.clock.t }, h.clock.t);
    const asset = h.repo.insertAsset({
      jobId: doneId,
      batchId: null,
      path: "/lib/done.mp4",
      sha256: "d".repeat(64),
      kind: "video",
      mime: "video/mp4",
      bytes: 10,
      width: 2,
      height: 2,
      durationMs: 1000,
      createdAt: h.clock.t,
      accountAlias: "Cloud",
      prompt: "done",
      filename: null,
    });
    const [leftoverId] = h.coord.createJobs(textJob("leftover"));
    await h.coord.init({ discardLeftoverJobs: true });
    expect(job(h, doneId).state).toBe("completed");
    expect(job(h, doneId).errorClass).toBeNull();
    expect(h.repo.getAsset(asset.id)).not.toBeNull();
    expect(h.repo.assetsForJob(doneId)).toHaveLength(1);
    expect(job(h, leftoverId).state).toBe("failed");
    expect(job(h, leftoverId).errorClass).toBe("DISCARDED_ON_STARTUP");
  }, 30_000);

  it("a stored busy account resets to ready, and work created after init dispatches and completes", async () => {
    h = makeHarness();
    const [A] = await seedAccounts(h, ["Cloud"]);
    const [leftoverId] = h.coord.createJobs(textJob("leftover"));
    h.repo.updateAccount(A, { state: "busy" });
    await h.coord.init({ discardLeftoverJobs: true });
    expect(h.repo.getAccount(A)!.state).toBe("ready");
    expect(job(h, leftoverId).state).toBe("failed");
    const [id] = h.coord.createJobs(textJob("fresh"));
    await settle(h);
    expect(job(h, id).state).toBe("completed");
  }, 30_000);

  it("without the flag, init reconciles as before — a queued job stays queued and then runs", async () => {
    h = makeHarness();
    await seedAccounts(h, ["Cloud"]);
    const [id] = h.coord.createJobs(textJob());
    await h.coord.init();
    expect(job(h, id).state).toBe("queued");
    await settle(h);
    expect(job(h, id).state).toBe("completed");
  }, 30_000);
});
