import { afterEach, describe, expect, it } from "vitest";
import { classifyMuseReply, quotaResetAt } from "../src/main/adapter/muse/selectors";
import { fakePng } from "../src/main/adapter/fake";
import type { Quota } from "../src/shared/types";
import { job, makeHarness, seedAccounts, settle, textJob, type Harness } from "./helpers";
import { makeApi, type ApiRig } from "./apiHelpers";

// Round 4 — quota exhaustion as a structured result. Production evidence (08/12): during a quota drain the
// extend steps failed as "Muse returned an image instead of a video" and fresh jobs as "Muse returned no
// files", indistinguishable from content refusals; callers kept burning attempts. These tests pin the three
// fixes: reply classification (incl. the image-attached case), the status fields, and the create-time refusal.

let h: Harness;
let rig: ApiRig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
  h?.close();
});

const nov2 = () => new Date(2026, 10, 2, 0, 0, 0, 0).getTime();
const HOUR = 3_600_000;

async function until(cond: () => boolean, ms = 6_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timeout waiting for condition");
    h.coord.runScheduler();
    await new Promise((r) => setTimeout(r, 10));
  }
}
const settled = (id: string) => ["completed", "failed", "needs_review", "cancelled"].includes(job(h, id).state);

describe("quota reply classification — the phrasings the classifier used to miss", () => {
  it("new wordings classify as quota; a plain non-limit reply does not", () => {
    expect(classifyMuseReply("You've hit your weekly limit.")).toBe("quota");
    expect(classifyMuseReply("Weekly limit resets on Nov 2")).toBe("quota");
    expect(classifyMuseReply("You have run out of usage for this week.")).toBe("quota");
    expect(classifyMuseReply("抱歉，您已达到每周使用上限。")).toBe("quota");
    expect(classifyMuseReply("本周额度已用完，请下周再来。")).toBe("quota");
    expect(classifyMuseReply("Bạn đã hết hạn mức tuần này.")).toBe("quota");
    expect(classifyMuseReply("Here is a summary of the scene you described.")).not.toBe("quota");
  });

  it("quotaResetAt reads the reset the reply itself names (EN + ZH), null when it names none", () => {
    const now = new Date(2026, 9, 26, 8, 0, 0, 0).getTime();
    expect(quotaResetAt("You've hit your weekly limit. Weekly limit resets on Nov 2.", now)).toBe(nov2());
    expect(quotaResetAt("抱歉，您已达到每周使用上限，每周限额将于11月2日重置。", now)).toBe(nov2());
    expect(quotaResetAt("本周额度已用完。", now)).toBeNull();
  });
});

describe("HTTP path — a limit reply is QUOTA_LIMIT, with or without a stray image attached", () => {
  it("image instead of a video + limit text → proven refusal: job requeued (not failed), account blocked until Muse's reset, freed account completes it", async () => {
    h = makeHarness({ gw: () => ({}) });
    const [A, B] = await seedAccounts(h, ["Mây", "Sương"]);
    h.gwCfg(A).reply = () => ({
      text: "You've hit your weekly limit. Weekly limit resets on Nov 2.",
      files: [{ name: "still.png", mime: "image/png", bytes: fakePng(7) }],
    });
    h.repo.updateAccount(B, { state: "paused" });
    const [id] = h.coord.createJobs(textJob("một con mèo chạy qua sân", { kind: "video" }));
    // The reply itself proves zero output (quota wording + the reset it names), so the job lands back in
    // the queue with the refusal recorded instead of failing; A is blocked until Muse's reset.
    await until(() => job(h, id).state === "queued" && job(h, id).errorClass === "QUOTA_LIMIT");
    const acc = h.repo.getAccount(A)!;
    expect(acc.state).toBe("limit_reached");
    expect(acc.quota?.limitFrom).toBe("muse");
    expect(acc.stateUntil).toBe(nov2());
    expect((h.gwCfg(A).sent ?? []).length).toBe(1);
    // Once another account can work, the same job runs there — no external resubmission needed.
    h.repo.updateAccount(B, { state: "ready" });
    await settle(h);
    expect(job(h, id).state).toBe("completed");
    expect(job(h, id).accountId).toBe(B);
  });

  it("no files at all + a Chinese limit notice → QUOTA_LIMIT too, job waits in the queue, blocked until the named reset", async () => {
    h = makeHarness({
      gw: () => ({ reply: () => ({ text: "抱歉，您已达到每周使用上限，每周限额将于11月2日重置。" }) }),
    });
    const [A] = await seedAccounts(h, ["Mây"]);
    const [id] = h.coord.createJobs(textJob("một con mèo chạy qua sân", { kind: "video" }));
    await until(() => job(h, id).errorClass === "QUOTA_LIMIT");
    expect(job(h, id).state).toBe("queued");
    const acc = h.repo.getAccount(A)!;
    expect(acc.state).toBe("limit_reached");
    expect(acc.stateUntil).toBe(nov2());
  });

  it("both accounts answer with a limit → the job waits in the queue (never failed, one send per account)", async () => {
    h = makeHarness({ gw: () => ({}) });
    const [A, B] = await seedAccounts(h, ["Mây", "Sương"]);
    const limit = () => ({ text: "You've hit your weekly limit. Weekly limit resets on Nov 2." });
    h.gwCfg(A).reply = limit;
    h.gwCfg(B).reply = limit;
    const [id] = h.coord.createJobs(textJob("một con mèo chạy qua sân", { kind: "video" }));
    await until(() => h.repo.getAccount(A)!.state === "limit_reached" && h.repo.getAccount(B)!.state === "limit_reached");
    await settle(h, 3);
    const j = job(h, id);
    expect(j.state).toBe("queued");
    expect(j.errorClass).toBe("QUOTA_LIMIT");
    expect((h.gwCfg(A).sent ?? []).length).toBe(1);
    expect((h.gwCfg(B).sent ?? []).length).toBe(1);
  });

  it("no files + a reply with no limit signal is UNSTRUCTURED_REPLY (round 6) and the account is NOT marked", async () => {
    h = makeHarness({
      gw: () => ({ reply: () => ({ text: "I could not finish that video, please try again." }) }),
    });
    const [A] = await seedAccounts(h, ["Mây"]);
    const [id] = h.coord.createJobs(textJob("một con mèo chạy qua sân", { kind: "video" }));
    await until(() => settled(id));
    const j = job(h, id);
    expect(j.state).toBe("failed");
    // Round 4's conservative criterion is unchanged (no limit signal ⇒ NOT quota, account unmarked); round 6
    // names the landing precisely: an unstructured reply, with the classification facts stored in details.
    expect(j.errorClass).toBe("UNSTRUCTURED_REPLY");
    expect(j.errorDetails).toMatchObject({ stage: "collect", manifest: "missing", replyClass: "text_only", mediaSeen: { image: 0, video: 0, file: 0 }, wantedKind: "video" });
    expect(h.repo.getAccount(A)!.state).not.toBe("limit_reached");
  });
});

describe("create — refused at once when every candidate account is quota-blocked", () => {
  const quotaSnap = (limitFrom: "muse" | "usage"): Quota => ({
    plan: "Free plan",
    usedPercent: 100,
    resetsOn: "Nov 2",
    resetAt: nov2(),
    additional: null,
    readAt: 0,
    limitFrom,
  });

  async function setup() {
    h = makeHarness();
    const [A, B] = await seedAccounts(h, ["Mây", "Sương"]);
    rig = await makeApi(h);
    return { A, B };
  }

  it("both accounts blocked → 429 quota_exhausted with retry_after at the earliest lift; one freed → accepted and runs there", async () => {
    const { A, B } = await setup();
    h.repo.updateAccount(A, { state: "limit_reached", stateUntil: h.clock.t + 2 * HOUR, quota: quotaSnap("muse") });
    h.repo.updateAccount(B, { state: "limit_reached", stateUntil: h.clock.t + 5 * HOUR, quota: quotaSnap("usage") });

    const refused = await rig!.req("POST", "/v1/jobs", { token: rig!.gen, json: { kind: "video", prompt: "a cat runs across a yard" } });
    expect(refused.status).toBe(429);
    expect(refused.json.code).toBe("quota_exhausted");
    expect(refused.json.retry_after).toBeGreaterThan(7_000);
    expect(refused.json.retry_after).toBeLessThanOrEqual(7_200);
    expect(refused.headers["retry-after"]).toBeDefined();

    h.repo.updateAccount(B, { state: "ready", stateUntil: null });
    const ok = await rig!.req("POST", "/v1/jobs", { token: rig!.gen, json: { kind: "video", prompt: "a cat runs across a yard" } });
    expect(ok.status).toBe(202);
    const id = ok.json.jobs[0].id as string;
    await settle(h);
    expect(job(h, id).state).toBe("completed");
    expect(job(h, id).accountId).toBe(B);
  });

  it("pinned to the blocked account → 429 even though another account is free; pinned to the free one → 202", async () => {
    const { A } = await setup();
    h.repo.updateAccount(A, { state: "limit_reached", stateUntil: h.clock.t + 2 * HOUR, quota: quotaSnap("muse") });

    const pinnedBlocked = await rig!.req("POST", "/v1/jobs", { token: rig!.gen, json: { kind: "video", prompt: "a cat runs across a yard", account: "Mây" } });
    expect(pinnedBlocked.status).toBe(429);
    expect(pinnedBlocked.json.code).toBe("quota_exhausted");

    const pinnedFree = await rig!.req("POST", "/v1/jobs", { token: rig!.gen, json: { kind: "video", prompt: "a cat runs across a yard", account: "Sương" } });
    expect(pinnedFree.status).toBe(202);
  });

  it("an expired block does not refuse: the account is a candidate again", async () => {
    const { A, B } = await setup();
    h.repo.updateAccount(A, { state: "limit_reached", stateUntil: h.clock.t - 1_000, quota: quotaSnap("muse") });
    h.repo.updateAccount(B, { state: "limit_reached", stateUntil: h.clock.t - 1_000, quota: quotaSnap("usage") });
    const ok = await rig!.req("POST", "/v1/jobs", { token: rig!.gen, json: { kind: "video", prompt: "a cat runs across a yard" } });
    expect(ok.status).toBe(202);
  });
});
