import { afterEach, describe, expect, it } from "vitest";
import { createJobSchema, mcpGenerateSchema, normaliseCreate, parseOrThrow } from "../src/shared/api/schemas";
import { openApiDocument } from "../src/shared/api/openapi";
import { TOOLS } from "../src/shared/api/mcpProtocol";
import { schedule, type SchedAccount, type SchedJob } from "../src/shared/scheduler";
import { VERIFIED_CAPABILITIES } from "../src/shared/capabilities";
import { makeApi, type ApiRig } from "./apiHelpers";
import { job, makeHarness, seedAccounts, textJob, type Harness } from "./helpers";

// Caller-demanded execution path (API `execution_path`): "http" pins a job to the direct channel, "ui" pins it
// to the Muse web page. The job is never silently sent on the other path — a demanded path that cannot take the
// job is refused at creation, and a demanded-HTTP job whose channel is switched off while it waits fails with
// the reason on its record. No demand (or "auto") behaves exactly as before.

describe("execution_path — API normalisation", () => {
  it("passes the demand through only when sent (R27: old requests gain no fingerprint field)", () => {
    const plain = normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x" }));
    expect("execution_path" in plain).toBe(false);
    const http = normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x", execution_path: "http" }));
    expect(http.execution_path).toBe("http");
    const frames = normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x", first_frame_id: "f1", last_frame_id: "f2", execution_path: "ui" }));
    expect(frames.mode).toBe("frames");
    expect(frames.execution_path).toBe("ui");
    const mcp = parseOrThrow(mcpGenerateSchema, { kind: "image", prompt: "x", execution_path: "http" });
    expect(mcp.execution_path).toBe("http");
    expect(() => parseOrThrow(createJobSchema, { kind: "video", prompt: "x", execution_path: "carrier-pigeon" })).toThrow();
  });

  it("agents can discover the field (OpenAPI CreateJob + Job, the MCP tool schema)", () => {
    const doc = openApiDocument("test") as { components: { schemas: { CreateJob: { properties: Record<string, unknown> }; Job: { properties: Record<string, unknown> } } } };
    expect(doc.components.schemas.CreateJob.properties).toHaveProperty("execution_path");
    expect(doc.components.schemas.Job.properties).toHaveProperty("execution_path");
    const gen = TOOLS.find((t) => t.name === "muse_generate")!;
    expect((gen.inputSchema as { properties: Record<string, unknown> }).properties).toHaveProperty("execution_path");
  });
});

describe("execution_path — scheduler never falls back", () => {
  const acc = (over: Partial<SchedAccount> = {}): SchedAccount => ({
    id: "a", state: "ready", proxyHealthy: true, running: 0, lastActiveAt: null, capabilities: {},
    execMode: "auto", maxConcurrent: 10, uiMaxConcurrent: 2, httpUsable: true, runningUi: 0, ...over,
  });
  const run = (accounts: SchedAccount[], jobOver: Partial<SchedJob> = {}) =>
    schedule({
      queued: [{ id: "j", kind: "video", mode: "text", accountPref: "auto", priority: 0, seq: 0, ...jobOver }],
      accounts, perAccount: 1, globalCap: 40, totalRunning: 0, verified: VERIFIED_CAPABILITIES, uiPagesCap: 8, uiPagesUsed: 0,
    });

  it("a demanded http job runs on the channel even when the account itself is UI-mode", () => {
    expect(run([acc({ execMode: "ui" })], { execPref: "http" })).toEqual([{ jobId: "j", accountId: "a", path: "http" }]);
  });

  it("a demanded http job waits when the channel is unusable — it is NOT rerouted to the page", () => {
    expect(run([acc({ httpUsable: false })], { execPref: "http" })).toEqual([]);
  });

  it("a demanded ui job runs on the page even when the account prefers the channel", () => {
    expect(run([acc({ execMode: "http" })], { execPref: "ui" })).toEqual([{ jobId: "j", accountId: "a", path: "ui" }]);
  });

  it("no demand keeps the old behaviour (auto falls back to the page when the channel is unusable)", () => {
    expect(run([acc({ httpUsable: false })])).toEqual([{ jobId: "j", accountId: "a", path: "ui" }]);
    expect(run([acc({})])).toEqual([{ jobId: "j", accountId: "a", path: "http" }]);
  });
});

describe("execution_path — coordinator", () => {
  let h: Harness;
  afterEach(() => h?.close());

  it("without a direct channel in the build, demanding http is refused at creation; ui and no demand are stored as asked", async () => {
    h = makeHarness();
    await seedAccounts(h, ["A"]);
    expect(() => h.coord.createJobs({ ...textJob("x", { kind: "video", mode: "text" }), execPref: "http" })).toThrow(/kênh trực tiếp/);
    const [ui] = h.coord.createJobs({ ...textJob("x", { kind: "video", mode: "text" }), execPref: "ui" });
    expect(job(h, ui).execPref).toBe("ui");
    const [plain] = h.coord.createJobs(textJob("x", { kind: "video", mode: "text" }));
    expect(job(h, plain).execPref).toBeNull();
  });

  it("with the channel on, a demanded http job is accepted and stored", async () => {
    h = makeHarness({ gw: () => ({}) });
    await seedAccounts(h, ["A"]);
    const [id] = h.coord.createJobs({ ...textJob("x", { kind: "video", mode: "text" }), execPref: "http" });
    expect(job(h, id).execPref).toBe("http");
  });

  it("with the channel switched off in Settings, demanding http is refused at creation", async () => {
    h = makeHarness({ gw: () => ({}) });
    await seedAccounts(h, ["A"]);
    h.coord.setSetting("bridgeHttpEnabled", false);
    expect(() => h.coord.createJobs({ ...textJob("x", { kind: "video", mode: "text" }), execPref: "http" })).toThrow(/đang tắt/);
  });

  it("a demanded-http job queued before the channel is switched off fails with the reason recorded — never rerouted", async () => {
    h = makeHarness({ gw: () => ({}) });
    await seedAccounts(h, ["A"]);
    const [id] = h.coord.createJobs({ ...textJob("x", { kind: "video", mode: "text" }), execPref: "http" });
    h.coord.setSetting("bridgeHttpEnabled", false);
    h.coord.runScheduler();
    const j = job(h, id);
    expect(j.state).toBe("failed");
    expect(j.errorClass).toBe("HTTP_CONNECT_FAILED");
    expect(j.errorMessage).toMatch(/kênh trực tiếp \(HTTP\)/);
    expect(j.execPath).toBeNull();
  });
});

describe("execution_path — REST surface", () => {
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

  it("POST /v1/jobs stores the demand and the job view reports it; an impossible demand is a 400", async () => {
    h = makeHarness();
    await seedAccounts(h, ["A"]);
    rig = await makeApi(h);
    const ui = await rig.req("POST", "/v1/jobs", { token: rig.gen, json: { kind: "video", prompt: "x", execution_path: "ui" } });
    expect(ui.status).toBe(202);
    expect(ui.json.jobs[0].execution_path).toBe("ui");
    expect(job(h, ui.json.jobs[0].id).execPref).toBe("ui");
    const plain = await rig.req("POST", "/v1/jobs", { token: rig.gen, json: { kind: "video", prompt: "x" } });
    expect(plain.json.jobs[0].execution_path).toBe("auto");
    // This build (test harness) has no direct channel: demanding it is refused, not silently queued for the page.
    const http = await rig.req("POST", "/v1/jobs", { token: rig.gen, json: { kind: "video", prompt: "x", execution_path: "http" } });
    expect(http.status).toBe(400);
    expect(http.json.code).toBe("capability_unavailable");
  });
});
