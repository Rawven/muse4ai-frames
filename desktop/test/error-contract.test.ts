import { afterEach, describe, expect, it } from "vitest";
import { fakeMp4, fakePng } from "../src/main/adapter/fake";
import { replyError } from "../src/main/adapter/muse/driver";
import { buildMessage } from "../src/main/adapter/muse/selectors";
import { classifyNoMediaOutcome, routeViolationDetails } from "../src/shared/errorContract";
import { parseJobResult } from "../src/shared/museResult";
import { buildMuseExtendMessage } from "../src/shared/museExtend";
import { toApiJob } from "../src/shared/api/jobView";
import { job, makeHarness, seedAccounts, textJob, type Harness } from "./helpers";

// Round 6 — the structured return contract, both hops:
//  hop 2 (Muse4AI ↔ the Muse session agent): the JSON task sheet out (tool_route included), the JSON
//  result manifest back (parsed first, classified when absent/invalid, audited for the route it used);
//  hop 1 (caller ↔ Muse4AI): every failure lands on a closed-enum code with retryable/retry_after/details,
//  and “no files” is split by what the reply actually was.

const fence = (obj: unknown) => "```json\n" + JSON.stringify(obj) + "\n```";
const okManifest = (via = "builtin") => fence({ schema: "muse4ai.job_result/1", status: "ok", kind: "video", files: [{ role: "result", name: "video.mp4", bytes: 42 }], executed_via: via, error: null });
const failManifest = (code: string, errorExtra: Record<string, unknown> = {}, via = "builtin") =>
  fence({ schema: "muse4ai.job_result/1", status: "failed", kind: "video", files: [], executed_via: via, error: { code, message: "nói ngắn", retryable: true, retry_after_s: null, reset_at: null, ...errorExtra } });

describe("result manifest — parser", () => {
  it("parses a valid success and a valid failure manifest (the last schema block wins)", () => {
    const ok = parseJobResult(`xong rồi\n${okManifest()}`);
    expect(ok.state).toBe("ok");
    if (ok.state === "ok") {
      expect(ok.manifest.status).toBe("ok");
      expect(ok.manifest.files).toEqual([{ role: "result", name: "video.mp4", bytes: 42 }]);
      expect(ok.manifest.executedVia).toBe("builtin");
    }
    const failed = parseJobResult(`${failManifest("quota_exhausted", { reset_at: "2026-11-02T00:00:00+07:00", retry_after_s: 3600 })}\n`);
    expect(failed.state).toBe("ok");
    if (failed.state === "ok") {
      expect(failed.manifest.error?.code).toBe("quota_exhausted");
      expect(failed.manifest.error?.resetAt).toBe(new Date("2026-11-02T00:00:00+07:00").getTime());
      expect(failed.manifest.error?.retryAfterS).toBe(3600);
    }
    // Unrelated JSON in the reply is not ours.
    expect(parseJobResult('kết quả: ```json\n{"a":1}\n```').state).toBe("missing");
    expect(parseJobResult("không có gì").state).toBe("missing");
  });

  it("a manifest that names the schema but is broken or off-enum is invalid, not missing", () => {
    expect(parseJobResult('```json\n{"schema":"muse4ai.job_result/1","status":"ok",\n```').state).toBe("invalid");
    expect(parseJobResult(failManifest("some_new_code")).state).toBe("invalid");
    expect(parseJobResult(fence({ schema: "muse4ai.job_result/1", status: "ok", kind: "video", files: [], executed_via: "builtin", error: { code: "provider_error" } })).state).toBe("invalid");
    expect(parseJobResult(fence({ schema: "muse4ai.job_result/1", status: "failed", kind: "video", files: [], executed_via: "builtin", error: null })).state).toBe("invalid");
  });
});

describe("no-media classification — the fallback order", () => {
  const base = { stage: "collect", mediaSeen: { image: 0, video: 0, file: 0 }, wantedKind: "video" as const, toolRoute: "builtin" as const, now: 1_000_000 };
  it("quota wins from either signal, with the manifest's reset first", () => {
    const byManifest = classifyNoMediaOutcome({ ...base, manifest: parseJobResult(failManifest("quota_exhausted", { reset_at: "2026-11-02T00:00:00+07:00" })), textClass: "text_only", replyText: "xong" });
    expect(byManifest.code).toBe("QUOTA_LIMIT");
    expect(byManifest.details.retryAfterAt).toBe(new Date("2026-11-02T00:00:00+07:00").getTime());
    const byText = classifyNoMediaOutcome({ ...base, manifest: { state: "missing" }, textClass: "quota", textResetAt: 2_000_000, mediaSeen: { image: 1, video: 0, file: 0 }, replyText: "weekly limit reached" });
    expect(byText.code).toBe("QUOTA_LIMIT");
  });
  it("splits the old UNKNOWN: wrong media / refusal / provider / claimed-missing / empty / unstructured", () => {
    expect(classifyNoMediaOutcome({ ...base, manifest: { state: "missing" }, textClass: "text_only", mediaSeen: { image: 1, video: 0, file: 0 }, replyText: "đây là ảnh" }).code).toBe("WRONG_MEDIA_TYPE");
    expect(classifyNoMediaOutcome({ ...base, manifest: { state: "missing" }, textClass: "refused", replyText: "policy" }).code).toBe("CONTENT_REFUSED");
    expect(classifyNoMediaOutcome({ ...base, manifest: { state: "missing" }, textClass: "provider_error", replyText: "upstream 502" }).code).toBe("PROVIDER_ERROR");
    expect(classifyNoMediaOutcome({ ...base, manifest: { state: "missing" }, textClass: "text_only", turnFailed: true, replyText: "" }).code).toBe("PROVIDER_ERROR");
    const claimed = classifyNoMediaOutcome({ ...base, manifest: parseJobResult(okManifest()), textClass: "text_only", replyText: okManifest() });
    expect(claimed.code).toBe("MEDIA_CLAIMED_MISSING");
    expect(claimed.review).toBe(true);
    expect(classifyNoMediaOutcome({ ...base, manifest: { state: "missing" }, textClass: "media_pending", replyText: "video.mp4 đây" }).code).toBe("MEDIA_CLAIMED_MISSING");
    expect(classifyNoMediaOutcome({ ...base, manifest: { state: "missing" }, textClass: "empty", replyText: "" }).code).toBe("EMPTY_RESPONSE");
    const un = classifyNoMediaOutcome({ ...base, manifest: { state: "missing" }, textClass: "text_only", replyText: "tôi không làm được việc này" });
    expect(un.code).toBe("UNSTRUCTURED_REPLY");
    expect(un.details).toMatchObject({ manifest: "missing", replyClass: "text_only", wantedKind: "video" });
    // An invalid manifest + quota wording still lands QUOTA_LIMIT (round 4's safety net), the invalidity recorded.
    const bad = classifyNoMediaOutcome({ ...base, manifest: { state: "invalid", excerpt: "{" }, textClass: "quota", replyText: "limit reached" });
    expect(bad.code).toBe("QUOTA_LIMIT");
    expect(bad.details.manifest).toBe("invalid");
  });
  it("a failed manifest with the wanted media nevertheless present is a review contradiction", () => {
    const o = classifyNoMediaOutcome({ ...base, manifest: parseJobResult(failManifest("provider_error")), textClass: "text_only", mediaSeen: { image: 0, video: 1, file: 0 }, replyText: failManifest("provider_error") });
    expect(o.code).toBe("PROVIDER_ERROR");
    expect(o.review).toBe(true);
  });
  it("route audit: executed_via against the demanded tool_route", () => {
    const v = routeViolationDetails({ stage: "collect", manifest: parseJobResult(okManifest("muse4ai")), toolRoute: "builtin", replyText: okManifest("muse4ai") });
    expect(v).toMatchObject({ routeViolation: true, toolRoute: "builtin", executedVia: "muse4ai" });
    expect(routeViolationDetails({ stage: "collect", manifest: parseJobResult(okManifest("builtin")), toolRoute: "builtin" })).toBeNull();
    expect(routeViolationDetails({ stage: "collect", manifest: { state: "missing" }, toolRoute: "builtin" })).toBeNull();
  });
});

describe("task sheet — what the session agent receives", () => {
  it("carries tool_route (default builtin), the parameters and the manifest requirement", () => {
    const m = buildMessage("video", "text", "nhảy", undefined, 6, "9:16", null, null);
    expect(m).toContain('"tool_route":"builtin"');
    expect(m).toContain('"duration_seconds":6');
    expect(m).toContain('"aspect_ratio":"9:16"');
    expect(m).toContain('do NOT call Muse4AI');
    expect(m).toContain('"schema":"muse4ai.job_result/1"');
    const routed = buildMessage("video", "text", "nhảy", undefined, null, null, null, null, "muse4ai");
    expect(routed).toContain('"tool_route":"muse4ai"');
    // Chat never goes through buildMessage's sheets (the guard keeps the legacy text).
    expect(buildMessage("chat", "text", "chào")).not.toContain("muse4ai-task");
  });
  it("extend messages carry the sheet too (operation extend, source, route)", () => {
    const m = buildMuseExtendMessage("sandbox://workspace/a.mp4", "directive", "đi tiếp", { toolRoute: "muse4ai" });
    expect(m).toContain('"operation":"extend"');
    expect(m).toContain('"source":"sandbox://workspace/a.mp4"');
    expect(m).toContain('"prompt":"đi tiếp"');
    expect(m).toContain('"tool_route":"muse4ai"');
    expect(m).toContain("muse4ai.job_result/1");
  });
});

describe("driver replyError — manifest first", () => {
  it("a failed manifest decides the class and carries details", () => {
    const e = replyError(failManifest("content_refused"));
    expect(e.cls).toBe("CONTENT_REFUSED");
    expect(e.detail.details).toMatchObject({ manifest: "ok", manifestCode: "content_refused" });
    expect(replyError(failManifest("quota_exhausted", { retry_after_s: 60 }), 1_000_000).cls).toBe("QUOTA_LIMIT");
    expect(replyError(failManifest("quota_exhausted", { retry_after_s: 60 }), 1_000_000).detail.resetAt).toBe(1_060_000);
  });
  it("no manifest: refusal text stays CONTENT_REFUSED, plain text is UNSTRUCTURED_REPLY (not a refusal)", () => {
    expect(replyError("I can't create that — it violates policy.").cls).toBe("CONTENT_REFUSED");
    const e = replyError("Tôi đã thử nhưng không xong.");
    expect(e.cls).toBe("UNSTRUCTURED_REPLY");
    expect(e.detail.definitive).toBe(true);
    expect(e.detail.details).toMatchObject({ manifest: "missing", replyClass: "text_only" });
  });
});

// ---------------------------------------------------------------- integration (direct channel)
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

async function runVideo(reply: () => { text: string; files?: { name: string; mime: string; bytes: Uint8Array }[] }, jobExtra: Record<string, unknown> = {}) {
  h = makeHarness({ gw: () => ({ reply }) });
  const [A] = await seedAccounts(h, ["Mây"]);
  const [id] = h.coord.createJobs({ ...textJob("một con mèo", { kind: "video" }), ...jobExtra });
  await until(() => settled(id));
  return { id, A };
}

describe("hop 2 over the direct channel — manifest outcomes", () => {
  it("a valid ok manifest + the file completes the job", async () => {
    const { id } = await runVideo(() => ({ text: okManifest(), files: [{ name: "video.mp4", mime: "video/mp4", bytes: fakeMp4(10) }] }));
    expect(job(h, id).state).toBe("completed");
  });

  it("executed_via contradicting the demanded route lands needs_review ROUTE_VIOLATION", async () => {
    const { id } = await runVideo(() => ({ text: okManifest("muse4ai"), files: [{ name: "video.mp4", mime: "video/mp4", bytes: fakeMp4(10) }] }));
    const j = job(h, id);
    expect(j.state).toBe("needs_review");
    expect(j.errorClass).toBe("ROUTE_VIOLATION");
    expect(j.errorDetails).toMatchObject({ routeViolation: true, toolRoute: "builtin", executedVia: "muse4ai" });
  });

  it("a manifest quota report marks the account until the manifest's own reset and requeues the job (proven zero output)", async () => {
    const reset = "2026-11-02T00:00:00+07:00";
    h = makeHarness({ gw: () => ({ reply: () => ({ text: failManifest("quota_exhausted", { reset_at: reset }) }) }) });
    const [A] = await seedAccounts(h, ["Mây"]);
    const [id] = h.coord.createJobs(textJob("một con mèo", { kind: "video" }));
    await until(() => job(h, id).errorClass === "QUOTA_LIMIT");
    const j = job(h, id);
    expect(j.state).toBe("queued");
    expect(j.errorClass).toBe("QUOTA_LIMIT");
    expect(j.errorDetails).toMatchObject({ manifest: "ok", manifestCode: "quota_exhausted", retryAfterAt: new Date(reset).getTime() });
    expect(h.repo.getAccount(A)!.state).toBe("limit_reached");
    expect(h.repo.getAccount(A)!.stateUntil).toBe(new Date(reset).getTime());
  });

  it("a manifest refusal is CONTENT_REFUSED with the manifest facts stored", async () => {
    const { id } = await runVideo(() => ({ text: failManifest("content_refused") }));
    const j = job(h, id);
    expect(j.state).toBe("failed");
    expect(j.errorClass).toBe("CONTENT_REFUSED");
    expect(j.errorDetails).toMatchObject({ manifest: "ok", manifestStatus: "failed", manifestCode: "content_refused" });
    // Hop 1: the API error object is the full contract.
    const view = toApiJob(j, [], "Mây", () => null);
    expect(view.error?.code).toBe("CONTENT_REFUSED");
    expect(view.error?.retryable).toBe(false);
    expect(view.error?.details).toMatchObject({ account: "Mây", execution_path: "http", kind: "video", manifest: "ok", manifest_code: "content_refused", tool_route: "builtin" });
    expect(view.tool_route).toBe("builtin");
  });

  it("a failed manifest with the video nevertheless attached goes to review, not into the library", async () => {
    const { id } = await runVideo(() => ({ text: failManifest("provider_error"), files: [{ name: "video.mp4", mime: "video/mp4", bytes: fakeMp4(10) }] }));
    const j = job(h, id);
    expect(j.state).toBe("needs_review");
    expect(j.errorClass).toBe("PROVIDER_ERROR");
    expect(h.repo.assetsForJob(id)).toHaveLength(0);
  });

  it("a broken manifest + plain text is UNSTRUCTURED_REPLY with manifest=invalid in details", async () => {
    const { id } = await runVideo(() => ({ text: 'gần xong\n```json\n{"schema":"muse4ai.job_result/1","status":"ok",\n```' }));
    const j = job(h, id);
    expect(j.state).toBe("failed");
    expect(j.errorClass).toBe("UNSTRUCTURED_REPLY");
    expect(j.errorDetails).toMatchObject({ manifest: "invalid" });
  });

  it("a still image for a video job is WRONG_MEDIA_TYPE; a claimed file with none present is MEDIA_CLAIMED_MISSING", async () => {
    const a = await runVideo(() => ({ text: "đây là ảnh", files: [{ name: "anh.png", mime: "image/png", bytes: fakePng(10) }] }));
    expect(job(h, a.id).errorClass).toBe("WRONG_MEDIA_TYPE");
    h.close();
    const b = await runVideo(() => ({ text: "Here is your generated video: video.mp4" }));
    const j = job(h, b.id);
    expect(j.state).toBe("needs_review");
    expect(j.errorClass).toBe("MEDIA_CLAIMED_MISSING");
    expect(j.errorDetails).toMatchObject({ replyClass: "media_pending", manifest: "missing" });
  });
});
