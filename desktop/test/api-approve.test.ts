import { afterEach, describe, expect, it } from "vitest";
import { TOOLS } from "../src/shared/api/mcpProtocol";
import { openApiDocument } from "../src/shared/api/openapi";
import { API_ROUTES } from "../src/main/api/server";
import { makeApi, mcpPost, type ApiRig } from "./apiHelpers";
import { job, makeHarness, seedAccounts, type Harness } from "./helpers";

// Programmatic approval of `needs_review` (POST /v1/jobs/{id}/approve + MCP muse_approve_job).
// needs_review is app-side state: the coordinator parks a job when a send's outcome cannot be verified
// (AMBIGUOUS_SUBMIT), downloads keep failing, or a run is interrupted — nothing inside the Muse session
// waits for a click. The API therefore resolves it through the coordinator's own resolveReview (the same
// function the app's queue UI calls): import / resend / dismiss, defaulting to import when the job has a
// Muse-side reference to pick up, else resend. The job view also exposes WHY the job waits (error class +
// recorded reason) so the caller knows what it is approving.

let h: Harness;
let rig: ApiRig | null = null;
afterEach(async () => {
  await rig?.close();
  rig = null;
  if (h) {
    await h.coord.stop();
    h.close();
  }
});

const PROMPT = "một tách cà phê trên bàn gỗ";

/** Creates one API job and parks it in needs_review the way the coordinator does (reason on the record). */
async function reviewJob(rig: ApiRig, over: Record<string, unknown> = {}): Promise<string> {
  const id = (await rig.req("POST", "/v1/jobs", { token: rig.gen, json: { kind: "image", prompt: PROMPT } })).json.jobs[0].id as string;
  h.repo.updateJob(id, { state: "needs_review", errorClass: "AMBIGUOUS_SUBMIT", errorMessage: "Không xác minh được Muse đã nhận lượt này", ...over }, h.clock.t);
  return id;
}

describe("approve — discovery", () => {
  it("the route is served and described; the MCP tool exists", () => {
    expect(API_ROUTES.find((r) => r.template === "/v1/jobs/{id}/approve")?.methods).toEqual(["POST"]);
    const doc = openApiDocument("test") as { paths: Record<string, unknown> };
    expect(doc.paths).toHaveProperty("/v1/jobs/{id}/approve");
    expect(TOOLS.find((t) => t.name === "muse_approve_job")).toBeTruthy();
  });
});

describe("approve — REST", () => {
  it("the job view says why the job waits (error class + recorded reason), not just a generic note", async () => {
    h = makeHarness();
    await seedAccounts(h, ["A"]);
    rig = await makeApi(h);
    const id = await reviewJob(rig);
    const r = await rig.req("GET", `/v1/jobs/${id}`, { token: rig.gen });
    expect(r.json).toMatchObject({
      status: "needs_review",
      needs_human: true,
      error: { code: "AMBIGUOUS_SUBMIT", message: "Không xác minh được Muse đã nhận lượt này" },
      note: "Không xác minh được Muse đã nhận lượt này",
    });
  });

  it("default resolution imports when the job has a Muse-side reference and account", async () => {
    h = makeHarness();
    const [acc] = await seedAccounts(h, ["A"]);
    rig = await makeApi(h);
    const id = await reviewJob(rig, { remoteRef: "thread-1", accountId: acc });
    const r = await rig.req("POST", `/v1/jobs/${id}/approve`, { token: rig.gen, json: {} });
    expect(r.status).toBe(200);
    // The view is built synchronously from resolveReview's result: import sends the job to pick up the result.
    expect(r.json.state).toBe("downloading");
  });

  it("default resolution resends when there is nothing to import; an explicit resend also queues", async () => {
    h = makeHarness();
    const [acc] = await seedAccounts(h, ["A"]);
    rig = await makeApi(h);
    const id = await reviewJob(rig);
    const r = await rig.req("POST", `/v1/jobs/${id}/approve`, { token: rig.gen });
    expect(r.status).toBe(200);
    expect(r.json.state).toBe("queued");
    const id2 = await reviewJob(rig, { remoteRef: "thread-2", accountId: acc });
    const r2 = await rig.req("POST", `/v1/jobs/${id2}/approve`, { token: rig.gen, json: { resolution: "resend" } });
    expect(r2.status).toBe(200);
    expect(r2.json.state).toBe("queued");
  });

  it("dismiss cancels the job; import without a reference is a 409 with the app's reason", async () => {
    h = makeHarness();
    await seedAccounts(h, ["A"]);
    rig = await makeApi(h);
    const id = await reviewJob(rig);
    const bad = await rig.req("POST", `/v1/jobs/${id}/approve`, { token: rig.gen, json: { resolution: "import" } });
    expect(bad.status).toBe(409);
    expect(bad.json.code).toBe("job_not_reviewable");
    expect(job(h, id).state).toBe("needs_review");
    const ok = await rig.req("POST", `/v1/jobs/${id}/approve`, { token: rig.gen, json: { resolution: "dismiss" } });
    expect(ok.status).toBe(200);
    expect(job(h, id).state).toBe("cancelled");
  });

  it("a job that is not waiting for review gets 409 job_not_reviewable; another key's job and a read key are refused", async () => {
    h = makeHarness();
    await seedAccounts(h, ["A"]);
    rig = await makeApi(h);
    const id = (await rig.req("POST", "/v1/jobs", { token: rig.gen, json: { kind: "image", prompt: PROMPT } })).json.jobs[0].id as string;
    const r = await rig.req("POST", `/v1/jobs/${id}/approve`, { token: rig.gen, json: {} });
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("job_not_reviewable");
    expect((await rig.req("POST", `/v1/jobs/nope/approve`, { token: rig.gen, json: {} })).status).toBe(404);
    const rid = await reviewJob(rig);
    expect((await rig.req("POST", `/v1/jobs/${rid}/approve`, { token: rig.read, json: {} })).status).toBe(403);
    expect(job(h, rid).state).toBe("needs_review");
  });

  it("cancel of a needs_review job still refuses — and now points at the approve endpoint", async () => {
    h = makeHarness();
    await seedAccounts(h, ["A"]);
    rig = await makeApi(h);
    const id = await reviewJob(rig);
    const c = await rig.req("POST", `/v1/jobs/${id}/cancel`, { token: rig.gen });
    expect(c.status).toBe(409);
    expect(c.json.code).toBe("job_not_cancellable");
    expect(c.json.detail).toMatch(/muse_approve_job/);
    expect(job(h, id).state).toBe("needs_review");
  });
});

describe("approve — MCP", () => {
  it("muse_approve_job resolves a review (dismiss) and refuses a job that is not waiting", async () => {
    h = makeHarness();
    await seedAccounts(h, ["A"]);
    rig = await makeApi(h);
    const id = await reviewJob(rig);
    const call = (args: unknown) => mcpPost(rig!, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "muse_approve_job", arguments: args } });
    const ok = await call({ job_id: id, resolution: "dismiss" });
    expect(ok.json.result.isError).toBe(false);
    expect(job(h, id).state).toBe("cancelled");
    const again = await call({ job_id: id, resolution: "dismiss" });
    expect(again.json.result.isError).toBe(true);
    expect(JSON.stringify(again.json.result)).toMatch(/job_not_reviewable/);
  });
});
