import { afterEach, describe, expect, it } from "vitest";
import { fakeMp4, fakePng } from "../src/main/adapter/fake";
import { videoQuotaEstimate } from "../src/shared/videoQuota";
import { VIDEO_QUOTA_WINDOW_MS } from "../src/shared/constants";
import { makeApi, mcpPost, type ApiRig } from "./apiHelpers";
import { job, makeHarness, seedAccounts, textJob, type Harness } from "./helpers";

// Round 7 — the rolling video-quota ledger. The limit it tracks is the Muse session's own built-in video
// tool window (per account, ~100 videos per rolling 24 h by the user's estimate), which no bridge quota
// read can see: the app counts its own completed Muse video jobs, accepts manual records/corrections,
// calibrates on real QUOTA_LIMIT replies, and exposes the estimate in /v1/status, GET /v1/quota and MCP.
// The ledger is an estimate and a hint — it never blocks job creation.

const H = 3_600_000;
const NOW = 10 * VIDEO_QUOTA_WINDOW_MS; // an arbitrary "now" far from 0 so window math has room on both sides
const ev = (at: number, delta = 1) => ({ at, delta });

describe("videoQuotaEstimate — the pure window arithmetic", () => {
  it("counts only the rolling 24 h: an event stops counting exactly when it is 24 h old", () => {
    const events = [ev(NOW - VIDEO_QUOTA_WINDOW_MS), ev(NOW - VIDEO_QUOTA_WINDOW_MS + 1), ev(NOW - H), ev(NOW + H)];
    const e = videoQuotaEstimate(events, null, NOW);
    expect(e).toMatchObject({ budget: 100, used: 2, remaining: 98, nextFreeAt: null, exhaustedUntil: null, oldestAt: NOW - VIDEO_QUOTA_WINDOW_MS + 1 });
  });

  it("a full window frees its next slot when the earliest needed event expires", () => {
    const events = [ev(NOW - 20 * H), ev(NOW - 10 * H), ev(NOW - H)];
    const e = videoQuotaEstimate(events, { budget: 3, exhaustedUntil: null }, NOW);
    expect(e).toMatchObject({ used: 3, remaining: 0, nextFreeAt: NOW - 20 * H + VIDEO_QUOTA_WINDOW_MS });
  });

  it("a calibration zeroes the estimate until its time, then the window math takes over again", () => {
    const state = { budget: null, exhaustedUntil: NOW + 2 * H };
    expect(videoQuotaEstimate([ev(NOW - H)], state, NOW)).toMatchObject({ used: 1, remaining: 0, exhaustedUntil: NOW + 2 * H, nextFreeAt: NOW + 2 * H });
    // The same state read after the calibration passed: the mark is spent.
    expect(videoQuotaEstimate([ev(NOW - H)], state, NOW + 3 * H)).toMatchObject({ used: 1, remaining: 99, exhaustedUntil: null, nextFreeAt: null });
  });

  it("corrections are signed deltas and the used count never goes below zero", () => {
    const e = videoQuotaEstimate([ev(NOW - H, 5), ev(NOW - H / 2, -2)], null, NOW);
    expect(e).toMatchObject({ used: 3, remaining: 97 });
    expect(videoQuotaEstimate([ev(NOW - H, -4)], null, NOW).used).toBe(0);
  });
});

// ---------------------------------------------------------------- coordinator hooks (direct channel)
let h: Harness;
afterEach(() => h?.close());

async function until(cond: () => boolean, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timeout waiting for condition");
    h.coord.runScheduler();
    await new Promise((r) => setTimeout(r, 10));
  }
}
const settled = (id: string) => ["completed", "failed", "needs_review", "cancelled"].includes(job(h, id).state);
const fence = (obj: unknown) => "```json\n" + JSON.stringify(obj) + "\n```";
const okManifest = () => fence({ schema: "muse4ai.job_result/1", status: "ok", kind: "video", files: [{ role: "result", name: "video.mp4", bytes: 42 }], executed_via: "builtin", error: null });
const quotaManifest = (resetIso: string) => fence({ schema: "muse4ai.job_result/1", status: "failed", kind: "video", files: [], executed_via: "builtin", error: { code: "quota_exhausted", message: "hết", retryable: true, retry_after_s: null, reset_at: resetIso } });

async function runJob(reply: () => { text: string; files?: { name: string; mime: string; bytes: Uint8Array }[] }, kind: "video" | "image" = "video") {
  h = makeHarness({ gw: () => ({ reply }) });
  const [A] = await seedAccounts(h, ["Mây"]);
  const [id] = h.coord.createJobs(textJob("một con mèo", { kind }));
  await until(() => settled(id));
  return { id, A };
}

describe("the ledger counts what the app produces — and calibrates on a real limit", () => {
  it("a completed Muse video job counts once; a failed one and an image job do not count", async () => {
    const ok = await runJob(() => ({ text: okManifest(), files: [{ name: "video.mp4", mime: "video/mp4", bytes: fakeMp4(10) }] }));
    expect(job(h, ok.id).state).toBe("completed");
    expect(h.repo.videoQuota(ok.A, h.clock.t)).toMatchObject({ used: 1, remaining: 99 });
    h.close();

    const img = await runJob(() => ({ text: "đây", files: [{ name: "anh.png", mime: "image/png", bytes: fakePng(10) }] }), "image");
    expect(job(h, img.id).state).toBe("completed");
    expect(h.repo.videoQuota(img.A, h.clock.t).used).toBe(0);
  });

  it("a QUOTA_LIMIT reply calibrates the account's ledger until the reply's own reset time", async () => {
    const reset = new Date(new Date("2026-10-26T08:00:00+07:00").getTime() + 5 * H).toISOString();
    h = makeHarness({ gw: () => ({ reply: () => ({ text: quotaManifest(reset) }) }) });
    const [A] = await seedAccounts(h, ["Mây"]);
    const [id] = h.coord.createJobs(textJob("một con mèo", { kind: "video" }));
    // The manifest's quota report is a proven zero-output refusal: the job goes back to the queue (it does
    // not settle), and the calibration lands with the account side effects all the same.
    await until(() => job(h, id).errorClass === "QUOTA_LIMIT");
    const r = { id, A };
    expect(job(h, r.id).state).toBe("queued");
    expect(job(h, r.id).errorClass).toBe("QUOTA_LIMIT");
    const est = h.repo.videoQuota(r.A, h.clock.t);
    expect(est).toMatchObject({ used: 0, remaining: 0, exhaustedUntil: new Date(reset).getTime(), nextFreeAt: new Date(reset).getTime() });
    // After the reset passes, the calibration is spent and the estimate is the plain window again.
    expect(h.repo.videoQuota(r.A, new Date(reset).getTime() + 1)).toMatchObject({ remaining: 100, exhaustedUntil: null });
  });
});

// ---------------------------------------------------------------- REST + MCP surface
let rig: ApiRig | null = null;
afterEach(async () => {
  await rig?.close();
  rig = null;
});

async function apiSetup() {
  h = makeHarness();
  const [A] = await seedAccounts(h, ["Mây"]);
  rig = await makeApi(h);
  return { A };
}

describe("GET /v1/quota, POST /v1/quota/adjust, muse_quota", () => {
  it("status carries video_quota per account; adjust writes are validated, scoped and auditable", async () => {
    const { A } = await apiSetup();
    const now = h.clock.t;
    h.repo.recordVideoQuotaEvent(A, { at: now - H, delta: 7, source: "job", jobId: "seed" }, now);

    const st = await rig!.req("GET", "/v1/status", { token: rig!.read });
    expect(st.status).toBe(200);
    expect(st.json.accounts.items[0].video_quota).toEqual({ used: 7, budget: 100, remaining: 93, next_free_at: null, exhausted_until: null, window_hours: 24, source: "ledger_estimate" });

    const q = await rig!.req("GET", "/v1/quota", { token: rig!.read });
    expect(q.status).toBe(200);
    expect(q.json).toMatchObject({ window_hours: 24, default_budget: 100, source: "ledger_estimate" });
    expect(q.json.accounts).toEqual([{ alias: "Mây", video_quota: { used: 7, budget: 100, remaining: 93, next_free_at: null, exhausted_until: null, window_hours: 24, source: "ledger_estimate" } }]);

    // A read-scope key cannot write; an unknown account and a bad count are 400s.
    const denied = await rig!.req("POST", "/v1/quota/adjust", { token: rig!.read, json: { account: "Mây", record: { count: 1 } } });
    expect(denied.status).toBe(403);
    const unknown = await rig!.req("POST", "/v1/quota/adjust", { token: rig!.gen, json: { account: "KhôngCó", record: { count: 1 } } });
    expect(unknown.status).toBe(400);
    const badCount = await rig!.req("POST", "/v1/quota/adjust", { token: rig!.gen, json: { account: "Mây", record: { count: 0 } } });
    expect(badCount.status).toBe(400);

    // Manual record of videos produced outside the app.
    const rec = await rig!.req("POST", "/v1/quota/adjust", { token: rig!.gen, json: { account: "Mây", record: { count: 3, note: "làm tay ngoài app" } } });
    expect(rec.status).toBe(200);
    expect(rec.json).toMatchObject({ account: "Mây", video_quota: { used: 10, remaining: 90 } });

    // Baseline correction + budget override + calibration, in one call.
    const untilIso = new Date(now + 2 * H).toISOString();
    const adj = await rig!.req("POST", "/v1/quota/adjust", { token: rig!.gen, json: { account: "Mây", set_used: 40, budget: 50, exhausted_until: untilIso } });
    expect(adj.status).toBe(200);
    expect(adj.json.video_quota).toMatchObject({ used: 40, budget: 50, remaining: 0, exhausted_until: untilIso, next_free_at: untilIso });
    // Clearing the calibration hands the estimate back to the window math.
    const cleared = await rig!.req("POST", "/v1/quota/adjust", { token: rig!.gen, json: { account: "Mây", exhausted_until: null } });
    expect(cleared.json.video_quota).toMatchObject({ used: 40, budget: 50, remaining: 10, exhausted_until: null });

    // The writes are ledger rows (auditable), not edits of history.
    const rows = h.repo.db.prepare("SELECT source, delta FROM video_quota_events WHERE account_id=? ORDER BY id").all(A) as unknown as { source: string; delta: number }[];
    expect(rows.map((r) => r.source)).toEqual(["job", "manual", "adjust"]);
    expect(rows.map((r) => r.delta)).toEqual([7, 3, 30]);
  });

  it("muse_quota reads with any scope and writes with generate; muse_status text carries the estimate", async () => {
    const { A } = await apiSetup();
    h.repo.recordVideoQuotaEvent(A, { at: h.clock.t, delta: 25, source: "job", jobId: "seed" }, h.clock.t);

    const read = await mcpPost(rig!, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "muse_quota", arguments: {} } }, { headers: { "mcp-protocol-version": "2025-11-25" } });
    expect(read.json.result.content[0].text).toContain("Mây: video window ≈75 of 100 left (used 25 in 24 h, ledger estimate)");
    expect(read.json.result.structuredContent.accounts[0].video_quota.used).toBe(25);

    const write = await mcpPost(rig!, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "muse_quota", arguments: { account: "Mây", record: { count: 5 } } } }, { headers: { "mcp-protocol-version": "2025-11-25" } });
    expect(write.json.result.content[0].text).toContain("≈70 of 100 left");

    const st = await mcpPost(rig!, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "muse_status", arguments: {} } }, { headers: { "mcp-protocol-version": "2025-11-25" } });
    expect(st.json.result.content[0].text).toContain("video window ≈70/100 left (ledger est.)");
    expect(st.json.result.structuredContent.accounts.items[0].video_quota).toMatchObject({ used: 30, remaining: 70 });
  });
});
