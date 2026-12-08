import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FACTS } from "@content/facts";
import { API_ROUTES } from "../src/main/api/server";
import { TOOLS, toolsFor } from "../src/shared/api/mcpProtocol";
import { SCOPE_LABEL } from "../src/shared/api/oauth";
import { STAFF_TOOL_NAMES } from "../src/shared/api/staffTools";
import { CATALOG } from "../src/shared/i18n/catalog";
import { fixtureMedia, makeApi, mcpPost, type ApiRig } from "./apiHelpers";
import { makeHarness, seedAccounts, settle, type Harness } from "./helpers";
import { makeStaffHarness, type StaffHarness } from "./staffHarness";

// Build 4.1 (docs/build-4.1/spec.md) — an agent moves one output of one of its own finished jobs to the OS trash:
// DELETE /v1/assets/{id} and the MCP tool muse_delete_output, both through ApiService.trashOutput. The real API server
// and coordinator on a real SQLite store, fake Muse underneath; the operating system's trash is the only stand-in.

let h: Harness;
let rig: ApiRig | null = null;
let pump: NodeJS.Timeout | null = null;
afterEach(async () => {
  if (pump) clearInterval(pump);
  pump = null;
  await rig?.close();
  rig = null;
  if (h) {
    await (h as Partial<StaffHarness>).staff?.idle().catch(() => undefined);
    await Promise.race([h.coord.idle(), new Promise((r) => setTimeout(r, 3000))]);
    await h.coord.stop();
    h.close();
  }
});

interface Os {
  trashed: string[];
  /** Set to make the operating system refuse the next moves (a file open in another program). */
  refuse: boolean;
  /** Each move waits for this, so a test can hold two calls in the middle of one. */
  gate: Promise<void> | null;
  events: { type: string; payload: unknown }[];
}

async function setup(): Promise<Os> {
  h = makeHarness({ cfg: () => ({ media: fixtureMedia, generateDelayMs: 0, submitDelayMs: 0 }) });
  await seedAccounts(h, ["Mây"]);
  const os: Os = { trashed: [], refuse: false, gate: null, events: [] };
  rig = await makeApi(h, {
    trashItem: async (file) => {
      if (os.gate) await os.gate;
      if (os.refuse) throw new Error("EBUSY: resource busy or locked");
      os.trashed.push(file);
    },
    onServiceEvent: (type, payload) => void os.events.push({ type, payload }),
  });
  return os;
}

/** One finished image job of `token` → its job id and the id of its single output. */
async function finishedImage(token: string, prompt = "Một tách cà phê trên bàn gỗ"): Promise<{ jobId: string; assetId: string }> {
  const r = await rig!.req("POST", "/v1/jobs", { token, json: { kind: "image", prompt } });
  expect(r.status, r.body.toString()).toBe(202);
  const jobId = r.json.jobs[0].id as string;
  await settle(h);
  const done = await rig!.req("GET", `/v1/jobs/${jobId}`, { token });
  expect(done.json.status).toBe("succeeded");
  expect(done.json.outputs).toHaveLength(1);
  return { jobId, assetId: done.json.outputs[0].asset_id as string };
}

const del = (assetId: string, token: string, headers: Record<string, string> = {}) => rig!.req("DELETE", `/v1/assets/${assetId}`, { token, headers });
const strip = (problem: Record<string, unknown>) => ({ ...problem, request_id: "" });

describe("AC-CLN-01 an agent moves one of its own outputs to the trash", () => {
  it("DELETE /v1/assets/{id} → 200, one trip to the OS trash, the Library hears it, the job shows the output gone, the file answers 410", async () => {
    const os = await setup();
    const { jobId, assetId } = await finishedImage(rig!.gen);
    const file = h.repo.getAsset(assetId)!.path;
    expect(fs.existsSync(file)).toBe(true);

    const r = await del(assetId, rig!.gen);
    expect(r.status, r.body.toString()).toBe(200);
    expect(r.json).toEqual({ asset_id: assetId, job_id: jobId, trashed: true, already_trashed: false });
    expect(os.trashed).toEqual([file]);
    expect(h.repo.getAsset(assetId)!.trashedAt).toBe(h.clock.t);
    expect(os.events.filter((e) => e.type === "asset").map((e) => (e.payload as { id: string; trashedAt: number | null }).id)).toEqual([assetId]);

    // The job stays (spec rule 4) and says the output is no longer there.
    const job = await rig!.req("GET", `/v1/jobs/${jobId}`, { token: rig!.gen });
    expect(job.status).toBe(200);
    expect(job.json.status).toBe("succeeded");
    expect(job.json.outputs).toHaveLength(1);
    expect(job.json.outputs[0]).toMatchObject({ asset_id: assetId, available: false, download_url: null, download_expires_at: null });
    const list = await rig!.req("GET", "/v1/jobs", { token: rig!.gen });
    expect(list.json.jobs.map((j: { id: string }) => j.id)).toEqual([jobId]);

    const gone = await rig!.req("GET", `/v1/assets/${assetId}/content`, { token: rig!.gen });
    expect(gone.status).toBe(410);
    expect(gone.json.code).toBe("asset_gone");
    // It appears in the request log like every other call: who, what, the answer — the route, never the file's id.
    const logged = rig!.api.requestLog().find((x) => x.method === "DELETE");
    expect(logged).toMatchObject({ method: "DELETE", route: "/v1/assets/{id}", status: 200, keyName: "Agent n8n" });
  });
});

describe("AC-CLN-02 calling again is safe", () => {
  it("a second call answers 200 already_trashed and does not go to the OS trash again", async () => {
    const os = await setup();
    const { jobId, assetId } = await finishedImage(rig!.gen);
    expect((await del(assetId, rig!.gen)).json.already_trashed).toBe(false);
    const stamp = h.repo.getAsset(assetId)!.trashedAt;
    h.clock.t += 60_000;
    const again = await del(assetId, rig!.gen);
    expect(again.status).toBe(200);
    expect(again.json).toEqual({ asset_id: assetId, job_id: jobId, trashed: true, already_trashed: true });
    expect(os.trashed).toHaveLength(1);
    expect(h.repo.getAsset(assetId)!.trashedAt).toBe(stamp);
    expect(os.events.filter((e) => e.type === "asset")).toHaveLength(1);
  });

  it("two calls at the same moment make exactly one trip to the OS trash and both answer 200", async () => {
    const os = await setup();
    const { assetId } = await finishedImage(rig!.gen);
    let open!: () => void;
    os.gate = new Promise<void>((r) => (open = r));
    const a = del(assetId, rig!.gen);
    const b = del(assetId, rig!.gen);
    // Both requests are inside the service before the operating system answers.
    await new Promise((r) => setTimeout(r, 150));
    expect(os.trashed).toEqual([]);
    open();
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.status, rb.status]).toEqual([200, 200]);
    expect([ra.json.trashed, rb.json.trashed]).toEqual([true, true]);
    expect([ra.json.already_trashed, rb.json.already_trashed].sort()).toEqual([false, true]);
    expect(os.trashed).toHaveLength(1);
    expect(os.events.filter((e) => e.type === "asset")).toHaveLength(1);
  });
});

describe("AC-CLN-03 only its own", () => {
  it("another key's output and an id that does not exist answer the same 404 and nothing changes", async () => {
    const os = await setup();
    const keyB = rig!.api.createKey("Agent B", "generate").token;
    const { assetId } = await finishedImage(rig!.gen);
    const theirs = await del(assetId, keyB);
    const none = await del("00000000-0000-4000-8000-000000000000", keyB);
    expect(theirs.status).toBe(404);
    expect(none.status).toBe(404);
    expect(theirs.json.code).toBe("not_found");
    expect(strip(theirs.json)).toEqual(strip(none.json));
    expect(os.trashed).toEqual([]);
    expect(h.repo.getAsset(assetId)!.trashedAt).toBeNull();
    // The owner still downloads it.
    expect((await rig!.req("HEAD", `/v1/assets/${assetId}/content`, { token: rig!.gen })).status).toBe(200);
  });

  it("a job made in the app's own window (no key) cannot be touched by any key", async () => {
    const os = await setup();
    const [studio] = h.coord.createJobs({ kind: "image", mode: "text", prompt: "Của người dùng", referenceIds: [], accountPref: "auto", repeat: 1, clientRequestId: "studio-1" });
    await settle(h);
    const [asset] = h.repo.assetsForJob(studio);
    expect(asset).toBeTruthy();
    const r = await del(asset.id, rig!.gen);
    expect(r.status).toBe(404);
    expect(os.trashed).toEqual([]);
    expect(h.repo.getAsset(asset.id)!.trashedAt).toBeNull();
  });

  it("a file an employee's task returned: the key that gave the task reads it but cannot discard it", async () => {
    const os: Os = { trashed: [], refuse: false, gate: null, events: [] };
    const sh = makeStaffHarness({
      gw: () => ({ completeMs: 10, ackDelayMs: 1, reply: () => ({ text: "Đây là kế hoạch", files: [{ name: "ke-hoach.md", mime: "text/markdown", bytes: new TextEncoder().encode("# Kế hoạch\n\n1. Mở bài\n") }] }) }),
    });
    h = sh;
    const [A] = await seedAccounts(h, ["Thử A"]);
    rig = await makeApi(h, { deps: { staff: { employees: sh.staff, tasks: sh.tasks } }, trashItem: async (f) => void os.trashed.push(f) });
    pump = setInterval(() => h.coord.runScheduler(), 10);
    const staffKey = rig.api.createKey("Quản lý", "staff").token;
    (await import("../src/main/adapter/fakeGateway")).FakeHttpChannel.fsOf(A).seed("IDENTITY.md", "Tôi là Biên kịch\n");
    const made = await rig.req("POST", "/v1/employees", { token: staffKey, json: { name: "Biên kịch", account: "Thử A" } });
    expect(made.status, made.body.toString()).toBe(201);

    const task = (await rig.req("POST", "/v1/tasks", { token: rig.gen, json: { employee: "bien-kich", prompt: "Lập kế hoạch ba hồi" } })).json.task.id as string;
    const waited = await rig.req("GET", `/v1/tasks/${task}/wait?timeout=20`, { token: rig.gen });
    expect(waited.json.task.status, waited.body.toString()).toBe("done");
    const files = waited.json.task.result.files as { asset_id: string; download_url: string | null }[];
    expect(files).toHaveLength(1);
    const assetId = files[0].asset_id;
    // It may read the file…
    expect((await rig.req("GET", `/v1/assets/${assetId}/content`, { token: rig.gen })).status).toBe(200);
    // …but the file belongs to the employee's task, not to the key: same answer as an id that does not exist.
    const none = await del("00000000-0000-4000-8000-000000000000", rig.gen);
    for (const token of [rig.gen, staffKey]) {
      const r = await del(assetId, token);
      expect(r.status).toBe(404);
      expect(strip(r.json)).toEqual(strip(none.json));
    }
    expect(os.trashed).toEqual([]);
    expect(h.repo.getAsset(assetId)!.trashedAt).toBeNull();
    expect((await rig.req("GET", `/v1/assets/${assetId}/content`, { token: rig.gen })).status).toBe(200);
  }, 60_000);
});

describe("AC-CLN-04 a view-only key cannot discard anything", () => {
  it("403 insufficient_scope over REST; the tool is listed for generate and staff, not for read", async () => {
    const os = await setup();
    const { assetId } = await finishedImage(rig!.gen);
    const r = await del(assetId, rig!.read);
    expect(r.status).toBe(403);
    expect(r.json.code).toBe("insufficient_scope");
    expect(os.trashed).toEqual([]);
    expect(h.repo.getAsset(assetId)!.trashedAt).toBeNull();

    const names = (scope: "read" | "generate" | "staff") => toolsFor("2025-11-25", scope).map((t) => t.name as string);
    expect(names("read")).not.toContain("muse_delete_output");
    expect(names("generate")).toContain("muse_delete_output");
    expect(names("staff")).toContain("muse_delete_output");
    // What the server itself answers to each key, and a direct call with the view-only key.
    const listed = async (token: string) => ((await mcpPost(rig!, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { token, headers: { "mcp-protocol-version": "2025-06-18" } })).json.result.tools as { name: string }[]).map((t) => t.name);
    expect(await listed(rig!.read)).not.toContain("muse_delete_output");
    expect(await listed(rig!.gen)).toContain("muse_delete_output");
    const call = await mcpPost(rig!, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "muse_delete_output", arguments: { asset_id: assetId } } }, { token: rig!.read, headers: { "mcp-protocol-version": "2025-06-18" } });
    expect(call.json.result.isError).toBe(true);
    expect(call.json.result.structuredContent.error).toMatchObject({ code: "insufficient_scope", status: 403 });
    expect(os.trashed).toEqual([]);
  });
});

describe("AC-CLN-05 never under work that is still going", () => {
  it("409 job_not_finished while the job is downloading or waits for a person; 409 asset_in_use while an extend chain that uses the file runs, waits or needs review", async () => {
    const os = await setup();
    const { jobId, assetId } = await finishedImage(rig!.gen);
    for (const state of ["downloading", "needs_review", "queued", "generating"] as const) {
      h.repo.updateJob(jobId, { state }, h.clock.t);
      const r = await del(assetId, rig!.gen);
      expect(r.status, state).toBe(409);
      expect(r.json.code, state).toBe("job_not_finished");
    }
    // An extend chain grows from the file (its root): the next step needs it, whatever the job's own end was.
    const chain = h.repo.insertChain({ accountId: h.repo.getJob(jobId)!.accountId!, rootAssetId: assetId, mode: "auto", directive: null, plan: { type: "steps", value: 2 }, maxSteps: 2, priority: 0, apiKeyId: null, clientRequestId: null, apiFingerprint: null, now: h.clock.t });
    // …and one step of that chain already came back: a second file of the same job, marked as the chain's step 1.
    const root = h.repo.getAsset(assetId)!;
    const stepPath = path.join(path.dirname(root.path), "step-1.png");
    fs.copyFileSync(root.path, stepPath);
    const step = h.repo.insertAsset({ jobId, batchId: root.batchId, path: stepPath, sha256: root.sha256, kind: root.kind, mime: root.mime, width: root.width, height: root.height, durationMs: root.durationMs, bytes: root.bytes, accountAlias: root.accountAlias, prompt: root.prompt, filename: null, chainId: chain.id, stepIndex: 1, createdAt: h.clock.t });
    for (const state of ["failed", "cancelled", "completed"] as const) {
      h.repo.updateJob(jobId, { state }, h.clock.t);
      for (const status of ["running", "waiting", "needs_review"] as const) {
        h.repo.updateChain(chain.id, { status }, h.clock.t);
        for (const [what, id] of [["root", assetId], ["step", step.id]] as const) {
          const r = await del(id, rig!.gen);
          expect(r.status, `${state}/${status}/${what}`).toBe(409);
          expect(r.json.code, `${state}/${status}/${what}`).toBe("asset_in_use");
        }
      }
    }
    expect(os.trashed).toEqual([]);
    expect(h.repo.getAsset(assetId)!.trashedAt).toBeNull();
    // The chain has stopped and the job is finished: now it goes.
    h.repo.updateChain(chain.id, { status: "stopped" }, h.clock.t);
    const ok = await del(assetId, rig!.gen);
    expect(ok.status, ok.body.toString()).toBe(200);
    expect(os.trashed).toHaveLength(1);
  });
});

describe("AC-CLN-06 the operating system refuses", () => {
  it("409 asset_in_use, nothing marked, the file still downloads; a later call succeeds", async () => {
    const os = await setup();
    const { assetId } = await finishedImage(rig!.gen);
    os.refuse = true;
    const r = await del(assetId, rig!.gen);
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("asset_in_use");
    expect(h.repo.getAsset(assetId)!.trashedAt).toBeNull();
    expect(os.events.filter((e) => e.type === "asset")).toEqual([]);
    expect((await rig!.req("HEAD", `/v1/assets/${assetId}/content`, { token: rig!.gen })).status).toBe(200);
    os.refuse = false;
    const ok = await del(assetId, rig!.gen);
    expect(ok.status).toBe(200);
    expect(ok.json.already_trashed).toBe(false);
    expect(os.trashed).toHaveLength(1);
  });
});

describe("AC-CLN-07 a file that already left the disk", () => {
  it("200, marked as discarded, the OS trash is not called", async () => {
    const os = await setup();
    const { jobId, assetId } = await finishedImage(rig!.gen);
    fs.rmSync(h.repo.getAsset(assetId)!.path);
    const r = await del(assetId, rig!.gen);
    expect(r.status, r.body.toString()).toBe(200);
    expect(r.json).toEqual({ asset_id: assetId, job_id: jobId, trashed: true, already_trashed: false });
    expect(os.trashed).toEqual([]);
    expect(h.repo.getAsset(assetId)!.trashedAt).not.toBeNull();
  });
});

describe("AC-CLN-08 the MCP tool does the same", () => {
  it("muse_delete_output: structured result, one trip to the OS trash, safe to repeat; its hints say destructive and idempotent", async () => {
    const os = await setup();
    const { jobId, assetId } = await finishedImage(rig!.gen);
    const post = (id: number, name: string, args: Record<string, unknown>) =>
      mcpPost(rig!, { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, { headers: { "mcp-protocol-version": "2025-06-18" } });
    const first = await post(1, "muse_delete_output", { asset_id: assetId });
    expect(first.status).toBe(200);
    expect(first.json.result.isError ?? false).toBe(false);
    expect(first.json.result.structuredContent).toEqual({ asset_id: assetId, job_id: jobId, trashed: true, already_trashed: false });
    expect(first.json.result.content[0].text).toContain(assetId);
    expect(os.trashed).toHaveLength(1);
    const again = await post(2, "muse_delete_output", { asset_id: assetId });
    expect(again.json.result.structuredContent).toMatchObject({ trashed: true, already_trashed: true });
    expect(os.trashed).toHaveLength(1);
    // The job read back through MCP shows the output gone.
    const job = await post(3, "muse_get_job", { job_id: jobId });
    expect(job.json.result.structuredContent.job.outputs[0]).toMatchObject({ asset_id: assetId, available: false, download_url: null });
    // Errors keep their code.
    const none = await post(4, "muse_delete_output", { asset_id: "khong-co" });
    expect(none.json.result.isError).toBe(true);
    expect(none.json.result.structuredContent.error).toMatchObject({ code: "not_found", status: 404 });
    const bad = await post(5, "muse_delete_output", { asset_id: assetId, force: true });
    expect(bad.json.result.isError).toBe(true);
    expect(bad.json.result.structuredContent.error.code).toBe("invalid_request");

    const def = TOOLS.find((t) => t.name === "muse_delete_output")!;
    expect(def.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    expect(def.write).toBe(true);
    expect(def.inputSchema).toMatchObject({ required: ["asset_id"], additionalProperties: false });
  });
});

describe("AC-CLN-09 everything an agent reads about it agrees with the app", () => {
  it("OpenAPI describes DELETE /v1/assets/{id}; the route table serves it; the shared facts list the same tools in the same order", async () => {
    await setup();
    const doc = (await rig!.req("GET", "/v1/openapi.json")).json as { paths: Record<string, Record<string, { responses: Record<string, unknown>; description?: string }>> };
    const op = doc.paths["/v1/assets/{id}"]?.delete;
    expect(op).toBeTruthy();
    expect(Object.keys(op.responses).sort()).toEqual(["200", "401", "403", "404", "409", "429"]);
    expect(op.description).toContain("job_not_finished");
    expect(op.description).toContain("asset_in_use");
    expect(op.description).toContain(FACTS.deleteOutputSince);
    expect(API_ROUTES.find((r) => r.template === "/v1/assets/{id}")?.methods).toEqual(["DELETE"]);
    // No key → 401 like every keyed route; another method → 405.
    expect((await rig!.req("DELETE", "/v1/assets/x", { token: null })).status).toBe(401);
    expect((await rig!.req("GET", "/v1/assets/x", { token: rig!.gen })).status).toBe(405);

    // The employees' tools have their own list (FACTS.staffTools, pinned in staff-docs.test.ts).
    expect([...FACTS.mcpTools]).toEqual(TOOLS.filter((t) => !STAFF_TOOL_NAMES.has(t.name)).map((t) => t.name));
  });

  it("the guide, the agent skill and the consent page name it; every new message has English", () => {
    const root = path.resolve(__dirname, "..", "..");
    const tools = fs.readFileSync(path.join(root, "agent-kit/muse4ai/references/tools.md"), "utf8");
    expect(tools).toContain("| `muse_delete_output` |");
    expect(tools).toContain("| `DELETE /v1/assets/{id}` |");
    const guide = fs.readFileSync(path.join(root, "content/docs/agents.ts"), "utf8");
    expect(guide.match(/FACTS\.mcpTools\[9\]/g)).toHaveLength(2); // English and Vietnamese
    expect(guide.match(/DELETE \/assets\/\{id\}/g)).toHaveLength(2);
    expect(FACTS.mcpTools[9]).toBe("muse_delete_output");

    expect(SCOPE_LABEL.generate).toContain("Thùng rác");
    expect(CATALOG[SCOPE_LABEL.generate]).toMatch(/trash/);
    for (const vi of [
      "Không có tệp này trong các lượt của khoá",
      "Lượt tạo ra tệp này chưa kết thúc — chờ lượt xong (hoặc huỷ lượt) rồi mới bỏ tệp",
      "Tệp này thuộc một chuỗi kéo dài chưa dừng — chờ chuỗi dừng (hoặc huỷ chuỗi) rồi mới bỏ tệp",
      "Máy không chuyển được tệp vào Thùng rác — tệp có thể đang mở ở chương trình khác; đóng nó rồi gọi lại",
    ]) {
      expect(typeof CATALOG[vi], vi).toBe("string");
    }
  });

  it("the refusals are answered in the caller's language", async () => {
    const os = await setup();
    const { jobId, assetId } = await finishedImage(rig!.gen);
    h.repo.updateJob(jobId, { state: "downloading" }, h.clock.t);
    const en = await del(assetId, rig!.gen, { "accept-language": "en" });
    const vi = await del(assetId, rig!.gen, { "accept-language": "vi" });
    expect(en.json).toMatchObject({ status: 409, code: "job_not_finished", title: "Job has not finished", detail: "The job that made this file has not finished — wait for it to finish (or cancel it) before discarding the file" });
    expect(vi.json).toMatchObject({ status: 409, code: "job_not_finished", title: "Job has not finished", detail: "Lượt tạo ra tệp này chưa kết thúc — chờ lượt xong (hoặc huỷ lượt) rồi mới bỏ tệp" });
    h.repo.updateJob(jobId, { state: "completed" }, h.clock.t);
    os.refuse = true;
    const busy = await del(assetId, rig!.gen, { "accept-language": "en" });
    expect(busy.json).toMatchObject({ status: 409, code: "asset_in_use", title: "File is still in use" });
    expect(busy.json.detail).toBe("The PC could not move the file to the trash — it may be open in another program; close it and call again");
  });
});
