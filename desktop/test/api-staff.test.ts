import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeHttpChannel } from "../src/main/adapter/fakeGateway";
import { API_ROUTES } from "../src/main/api/server";
import { readZip } from "../src/main/zip";
import { toolsFor } from "../src/shared/api/mcpProtocol";
import { opaque, pkceChallenge, SCOPE_LABEL } from "../src/shared/api/oauth";
import { openApiDocument } from "../src/shared/api/openapi";
import { STAFF_TOOLS } from "../src/shared/api/staffTools";
import { ARCHIVE_MANIFEST } from "../src/shared/employee";
import { tl } from "../src/shared/i18n";
import { makeApi, type ApiRig, type ReqOpts, type Res } from "./apiHelpers";
import { makeHarness, seedAccounts } from "./helpers";
import { makeStaffHarness, type StaffHarness } from "./staffHarness";

// Build 4.0 P6 — employees and their tasks over REST and MCP: the real API server and MCP handler on the real
// coordinator and the employee/task services (joined as main.ts joins them), with the fake Muse underneath.

let h: StaffHarness;
let rig: ApiRig;
let A: string, B: string;
let staffKey: string;
let pump: NodeJS.Timeout;
const clients: Client[] = [];

beforeEach(async () => {
  h = makeStaffHarness();
  [A, B] = await seedAccounts(h, ["Thử A", "Thử B"]);
  rig = await makeApi(h, { deps: { staff: { employees: h.staff, tasks: h.tasks } } });
  staffKey = rig.api.createKey("Quản lý", "staff").token;
  // The app's scheduler ticks by itself; here the test keeps it going so a long poll has something to wait for.
  pump = setInterval(() => h.coord.runScheduler(), 10);
});
afterEach(async () => {
  clearInterval(pump);
  for (const c of clients.splice(0)) await c.close().catch(() => undefined);
  await rig.close();
  await h.staff.idle().catch(() => undefined);
  await Promise.race([h.coord.idle(), new Promise((r) => setTimeout(r, 3000))]);
  await h.coord.stop();
  h.close();
});

const fsOf = (id: string) => FakeHttpChannel.fsOf(id);
const IDENTITY = "Tôi là Biên kịch — viết kịch bản ba hồi\n";
function seed(id: string): void {
  fsOf(id).seed("IDENTITY.md", IDENTITY).seed("SOUL.md", "Giọng ấm, câu ngắn\n").seed("memory/2026-12-04.md", "hôm nay viết ba cảnh\n");
}
const sent = (id: string) => (h.gwCfg(id).sent ?? []).map((s) => s.prompt);
const as = (token: string) => (method: string, p: string, o: ReqOpts = {}): Promise<Res> => rig.req(method, p, { token, ...o });
const staff = (method: string, p: string, o: ReqOpts = {}) => as(staffKey)(method, p, o);
const gen = (method: string, p: string, o: ReqOpts = {}) => as(rig.gen)(method, p, o);
const read = (method: string, p: string, o: ReqOpts = {}) => as(rig.read)(method, p, o);
const ZIP_LIMITS = { maxEntries: 5000, maxFileBytes: 8 * 1024 * 1024, maxTotalBytes: 128 * 1024 * 1024 };

async function mcp(token: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`${rig.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  const c = new Client({ name: "muse-test", version: "1.0.0" });
  await c.connect(transport);
  clients.push(c);
  return c;
}
interface ToolResult {
  isError: boolean;
  data: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  text: string;
  links: { uri: string; name: string; mimeType: string }[];
}
async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  const r = await c.callTool({ name, arguments: args });
  const content = r.content as { type: string; text?: string; uri?: string; name?: string; mimeType?: string }[];
  return {
    isError: r.isError === true,
    data: r.structuredContent,
    text: content.find((x) => x.type === "text")?.text ?? "",
    links: content.filter((x) => x.type === "resource_link").map((x) => ({ uri: x.uri!, name: x.name!, mimeType: x.mimeType! })),
  };
}
/** The employee “Biên kịch” on account A, made through the API with the staff key. */
async function bienKich(): Promise<string> {
  seed(A);
  const r = await staff("POST", "/v1/employees", { json: { name: "Biên kịch", account: "Thử A" } });
  expect(r.status, r.body.toString()).toBe(201);
  return r.json.employee.id;
}

describe("AC-API-01 every operation has a REST route and an MCP tool, and both are listed", () => {
  it("the OpenAPI document describes every route the server answers, with the same methods — and nothing else", async () => {
    const doc = (await rig.req("GET", "/v1/openapi.json")).json as { paths: Record<string, Record<string, unknown>>; components: { schemas: Record<string, unknown> } };
    const described = Object.entries(doc.paths)
      .flatMap(([template, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${template}`))
      .sort();
    // HEAD is GET without a body; /mcp is described by its POST only (GET/DELETE answer 405 by design).
    const served = API_ROUTES.flatMap((r) => (r.template === "/mcp" ? ["POST /mcp"] : r.methods.filter((m) => m !== "HEAD").map((m) => `${m} ${r.template}`))).sort();
    expect(described).toEqual(served);
    for (const want of [
      "GET /v1/employees",
      "GET /v1/employees/{ref}",
      "POST /v1/tasks",
      "POST /v1/tasks/{code}/messages",
      "POST /v1/tasks/{code}/cancel",
      "GET /v1/tasks/{code}",
      "GET /v1/tasks/{code}/wait",
      "GET /v1/tasks",
      "POST /v1/employees",
      "PATCH /v1/employees/{ref}",
      "DELETE /v1/employees/{ref}",
      "POST /v1/employees/{ref}/sync",
      "GET /v1/employees/{ref}/files",
      "GET /v1/employees/{ref}/files/{path}",
      "PUT /v1/employees/{ref}/files/{path}",
      "GET /v1/employees/{ref}/snapshots",
      "POST /v1/employees/{ref}/snapshots/{id}/restore",
      "POST /v1/employees/{ref}/account",
      "DELETE /v1/employees/{ref}/account",
      "GET /v1/employees/{ref}/swaps",
      "POST /v1/employees/{ref}/swaps/{id}/retry",
      "POST /v1/employees/{ref}/swaps/{id}/undo",
      "GET /v1/accounts",
      "GET /v1/employees/{ref}/export",
      "POST /v1/employees/import",
    ])
      expect(described, want).toContain(want);
    // Every schema a path points at exists.
    const refs = JSON.stringify(doc.paths).match(/#\/components\/schemas\/(\w+)/g) ?? [];
    for (const r of new Set(refs)) expect(doc.components.schemas, r).toHaveProperty(r.split("/").pop()!);
    // An app without employees describes none of it.
    expect(Object.keys((openApiDocument("x", false) as typeof doc).paths).filter((p) => /employees|tasks|accounts/.test(p))).toEqual([]);
  });

  it("tools/list holds the 24 employee and task tools of the table", async () => {
    const names = (await (await mcp(staffKey)).listTools()).tools.map((t) => t.name);
    for (const want of [
      "employee_list",
      "employee_get",
      "task_create",
      "task_reply",
      "task_cancel",
      "task_get",
      "task_wait",
      "task_list",
      "employee_create",
      "employee_update",
      "employee_delete",
      "employee_sync",
      "employee_files",
      "employee_file_read",
      "employee_file_write",
      "employee_snapshots",
      "employee_restore",
      "employee_set_account",
      "employee_swaps",
      "employee_swap_retry",
      "employee_swap_undo",
      "account_list",
      "employee_export",
    ])
      expect(names, want).toContain(want);
    expect(STAFF_TOOLS).toHaveLength(24);
    expect(names).toHaveLength(10 + STAFF_TOOLS.length);
  });

  it("an app that runs without employees answers 404 on their routes and lists none of their tools", async () => {
    const bare = makeHarness();
    const plain = await makeApi(bare);
    try {
      const key = plain.api.createKey("Quản lý", "staff").token;
      expect((await plain.req("GET", "/v1/employees", { token: key })).status).toBe(404);
      expect((await plain.req("POST", "/v1/tasks", { token: key, json: { employee: "x", prompt: "y" } })).status).toBe(404);
      const transport = new StreamableHTTPClientTransport(new URL(`${plain.base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } });
      const c = new Client({ name: "muse-test", version: "1.0.0" });
      await c.connect(transport);
      clients.push(c);
      expect((await c.listTools()).tools.map((t) => t.name).filter((n) => /^(employee|task|account)_/.test(n))).toEqual([]);
      const unknown = await plain.req("POST", "/mcp", {
        token: key,
        json: { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "employee_list", arguments: {} } },
        headers: { accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-11-25" },
      });
      expect(unknown.json.error.message).toBe("Unknown tool: employee_list");
      const doc = (await plain.req("GET", "/v1/openapi.json")).json as { paths: Record<string, unknown> };
      expect(Object.keys(doc.paths).some((p) => /employees|tasks|accounts/.test(p))).toBe(false);
      await c.close().catch(() => undefined);
    } finally {
      await plain.close();
      await bare.coord.stop();
      bare.close();
    }
  });
});

describe("AC-API-08 (fake Muse) the whole way through, over REST and again over MCP", () => {
  it("REST: employee from an account → backup → read IDENTITY.md → task → wait → result → follow-up → ZIP → move to the loose account → new task → history → delete", async () => {
    seed(A);
    // 1. An employee from the loose, ready account “Thử A”.
    const made = await staff("POST", "/v1/employees", { json: { name: "Biên kịch", description: "Viết kịch bản", account: "Thử A" } });
    expect(made.status, made.body.toString()).toBe(201);
    const emp = made.json.employee;
    expect(emp).toMatchObject({ handle: "bien-kich", name: "Biên kịch", status: "idle", has_account: true, account: "Thử A", files: 3 });
    expect(made.headers.location).toBe(`/v1/employees/${emp.id}`);
    expect((await staff("GET", "/v1/employees")).json.employees.map((e: { handle: string }) => e.handle)).toEqual(["bien-kich"]);

    // 2. Back up now: nothing changed; then Muse writes a note and the next backup sees it.
    expect((await staff("POST", "/v1/employees/bien-kich/sync")).json).toMatchObject({ changed: false, files: 3 });
    fsOf(A).seed("memory/2026-12-05.md", "đã chốt tên nhân vật\n");
    const sync = await staff("POST", `/v1/employees/${emp.id}/sync`);
    expect(sync.json).toMatchObject({ changed: true, changed_files: 1, files: 4 });
    expect(sync.json.snapshot_id).toBeTruthy();

    // 3. Read IDENTITY.md — the exact bytes; write a file — it reaches Muse.
    const files = await staff("GET", "/v1/employees/bien-kich/files");
    expect(files.json.files.map((f: { path: string }) => f.path).sort()).toEqual(["IDENTITY.md", "SOUL.md", "memory/2026-12-04.md", "memory/2026-12-05.md"]);
    const id = await staff("GET", "/v1/employees/bien-kich/files/IDENTITY.md");
    expect(id.status).toBe(200);
    expect(id.body.toString("utf8")).toBe(IDENTITY);
    expect(id.headers["content-type"]).toContain("text/markdown");
    expect(id.headers.etag).toBe(`"${files.json.files.find((f: { path: string }) => f.path === "IDENTITY.md").sha256}"`);
    const put = await staff("PUT", "/v1/employees/bien-kich/files/memory/ghi-chu.md", { body: Buffer.from("Khách thích kết mở\n", "utf8"), headers: { "content-type": "text/markdown" } });
    expect(put.status, put.body.toString()).toBe(200);
    expect(put.json.file).toMatchObject({ path: "memory/ghi-chu.md", bytes: Buffer.byteLength("Khách thích kết mở\n") });
    expect(fsOf(A).text("memory/ghi-chu.md")).toBe("Khách thích kết mở\n");
    expect((await staff("GET", "/v1/employees/bien-kich/files/memory/ghi-chu.md")).body.toString("utf8")).toBe("Khách thích kết mở\n");

    // 4. A task, waited for, with its result.
    const given = await staff("POST", "/v1/tasks", { json: { employee: "bien-kich", prompt: "Viết ba cảnh mở đầu", title: "Mở đầu" }, headers: { "idempotency-key": "az-1" } });
    expect(given.status, given.body.toString()).toBe(201);
    const code = given.json.task.id as string;
    expect(code).toMatch(/^V-\d{4}$/);
    expect(given.headers.location).toBe(`/v1/tasks/${code}`);
    expect(given.json.task).toMatchObject({ title: "Mở đầu", employee: { handle: "bien-kich" }, prompt: "Viết ba cảnh mở đầu", given_by: "Quản lý" });
    const done = await staff("GET", `/v1/tasks/${code}/wait?timeout=20`);
    expect(done.status).toBe(200);
    expect(done.json).toMatchObject({ timed_out: false, task: { id: code, status: "done", account: "Thử A", turn_count: 1, result: { text: "Trả lời: Viết ba cảnh mở đầu", truncated: false } } });
    expect(sent(A)).toEqual(["Viết ba cảnh mở đầu"]);

    // 5. A follow-up in the same conversation.
    const reply = await staff("POST", `/v1/tasks/${code}/messages`, { json: { message: "Rút gọn còn một cảnh" } });
    expect(reply.status, reply.body.toString()).toBe(200);
    const done2 = (await staff("GET", `/v1/tasks/${code}/wait?timeout=20`)).json.task;
    expect(done2).toMatchObject({ status: "done", turn_count: 2, result: { text: "Trả lời: Rút gọn còn một cảnh" } });
    expect(done2.turns.map((t: { message: string; new_conversation: boolean }) => [t.message, t.new_conversation])).toEqual([
      ["Viết ba cảnh mở đầu", false],
      ["Rút gọn còn một cảnh", false],
    ]);
    expect((await staff("GET", "/v1/tasks")).json.tasks.map((t: { id: string }) => t.id)).toEqual([code]);

    // 6. The ZIP: with the key, and through a signed link without one.
    const zip = await staff("GET", "/v1/employees/bien-kich/export");
    expect(zip.status).toBe(200);
    expect(zip.headers["content-type"]).toBe("application/zip");
    const entries = readZip(zip.body, ZIP_LIMITS);
    const names = entries.map((e) => e.name);
    expect(names).toContain(ARCHIVE_MANIFEST);
    expect(names).toContain("files/IDENTITY.md");
    expect(Buffer.from(entries.find((e) => e.name === "files/IDENTITY.md")!.data).toString("utf8")).toBe(IDENTITY);
    // The package carries no account: neither its name nor its id.
    expect(zip.body.includes(Buffer.from("Thử A"))).toBe(false);
    expect(zip.body.includes(Buffer.from(A))).toBe(false);
    const link = await staff("POST", "/v1/employees/bien-kich/export-link");
    expect(link.status).toBe(200);
    const signed = await rig.req("GET", link.json.download_url.slice(rig.base.length), { token: null });
    expect(signed.status).toBe(200);
    expect(readZip(signed.body, ZIP_LIMITS).map((e) => e.name).sort()).toEqual(names.sort());

    // 7. Move to the loose account “Thử B” (merge): its files are written there, read back and compared.
    const accounts = (await staff("GET", "/v1/accounts")).json.accounts;
    expect(accounts.map((a: { alias: string; available: boolean; employee: { handle: string } | null }) => [a.alias, a.available, a.employee?.handle ?? null])).toEqual([
      ["Thử A", false, "bien-kich"],
      ["Thử B", true, null],
    ]);
    const swap = await staff("POST", "/v1/employees/bien-kich/account", { json: { account: "Thử B" } });
    expect(swap.status, swap.body.toString()).toBe(200);
    expect(swap.json.swap).toMatchObject({ status: "done", from_account: "Thử A", to_account: "Thử B", mode: "merge", error: null });
    expect(swap.json.employee).toMatchObject({ account: "Thử B", status: "idle" });
    expect(fsOf(B).text("IDENTITY.md")).toBe(IDENTITY);
    expect(fsOf(B).text("memory/ghi-chu.md")).toBe("Khách thích kết mở\n");

    // 8. A new task runs on the new account only.
    const t2 = (await staff("POST", "/v1/tasks", { json: { employee: "bien-kich", prompt: "Viết cảnh kết" } })).json.task.id as string;
    expect((await staff("GET", `/v1/tasks/${t2}/wait?timeout=20`)).json.task).toMatchObject({ status: "done", account: "Thử B", result: { text: "Trả lời: Viết cảnh kết" } });
    expect(sent(B)).toEqual(["Viết cảnh kết"]);
    expect(sent(A)).toHaveLength(2);

    // 9. History, backups and a restore.
    const swaps = (await staff("GET", "/v1/employees/bien-kich/swaps")).json.swaps;
    expect(swaps.map((s: { from_account: string; to_account: string; status: string }) => [s.from_account, s.to_account, s.status])).toEqual([["Thử A", "Thử B", "done"]]);
    const snaps = (await staff("GET", "/v1/employees/bien-kich/snapshots")).json.snapshots as { id: string; files: number }[];
    expect(snaps.length).toBeGreaterThanOrEqual(3);
    const first = snaps[snaps.length - 1];
    expect(first.files).toBe(3);
    const restored = await staff("POST", `/v1/employees/bien-kich/snapshots/${first.id}/restore`);
    expect(restored.status, restored.body.toString()).toBe(200);
    expect((await staff("GET", "/v1/employees/bien-kich/files")).json.files.map((f: { path: string }) => f.path).sort()).toEqual(["IDENTITY.md", "SOUL.md", "memory/2026-12-04.md"]);

    // 10. Delete: needs the exact name; then it is gone and its account is loose again.
    expect((await staff("DELETE", "/v1/employees/bien-kich")).json).toMatchObject({ status: 400, code: "confirmation_required" });
    expect((await staff("DELETE", "/v1/employees/bien-kich?confirm_name=bien%20kich")).status).toBe(400);
    const del = await staff("DELETE", `/v1/employees/bien-kich?confirm_name=${encodeURIComponent("Biên kịch")}`);
    expect(del.status, del.body.toString()).toBe(200);
    expect(del.json).toEqual({ deleted: true, id: emp.id });
    expect((await staff("GET", "/v1/employees/bien-kich")).status).toBe(404);
    expect((await staff("GET", "/v1/accounts")).json.accounts.map((a: { available: boolean }) => a.available)).toEqual([true, true]);
  }, 60_000);

  it("MCP (official SDK): the same steps through the tools", async () => {
    seed(A);
    const c = await mcp(staffKey);
    const made = await call(c, "employee_create", { name: "Biên kịch", account: "Thử A" });
    expect(made.isError, made.text).toBe(false);
    expect(made.data.employee).toMatchObject({ handle: "bien-kich", account: "Thử A", status: "idle", files: 3 });
    expect((await call(c, "employee_list")).data.employees.map((e: { handle: string }) => e.handle)).toEqual(["bien-kich"]);

    fsOf(A).seed("memory/2026-12-05.md", "đã chốt tên nhân vật\n");
    expect((await call(c, "employee_sync", { employee: "bien-kich" })).data).toMatchObject({ changed: true, changed_files: 1, files: 4 });
    expect((await call(c, "employee_files", { employee: "bien-kich" })).data.files).toHaveLength(4);
    const id = await call(c, "employee_file_read", { employee: "bien-kich", path: "IDENTITY.md" });
    expect(id.data.file).toMatchObject({ path: "IDENTITY.md", encoding: "utf8", text: IDENTITY });
    const wrote = await call(c, "employee_file_write", { employee: "bien-kich", path: "memory/ghi-chu.md", text: "Khách thích kết mở\n" });
    expect(wrote.isError, wrote.text).toBe(false);
    expect(fsOf(A).text("memory/ghi-chu.md")).toBe("Khách thích kết mở\n");

    // Give and wait in one call.
    const given = await call(c, "task_create", { employee: "bien-kich", prompt: "Viết ba cảnh mở đầu", request_id: "mcp-az-1", wait_seconds: 20 });
    expect(given.isError, given.text).toBe(false);
    const code = given.data.task.id as string;
    expect(given.data.task).toMatchObject({ status: "done", result: { text: "Trả lời: Viết ba cảnh mở đầu" } });
    expect(given.text).toContain(`task ${code} for @bien-kich: done`);
    expect(given.text).toContain("Trả lời: Viết ba cảnh mở đầu");
    // The same request_id is the same task, nothing is sent again.
    const again = await call(c, "task_create", { employee: "bien-kich", prompt: "Viết ba cảnh mở đầu", request_id: "mcp-az-1" });
    expect(again.data).toMatchObject({ replayed: true, task: { id: code } });
    expect(sent(A)).toEqual(["Viết ba cảnh mở đầu"]);

    const reply = await call(c, "task_reply", { task: code, message: "Rút gọn còn một cảnh" });
    expect(reply.isError, reply.text).toBe(false);
    const waited = await call(c, "task_wait", { task: code, timeout_seconds: 20 });
    expect(waited.data).toMatchObject({ timed_out: false, task: { status: "done", turn_count: 2, result: { text: "Trả lời: Rút gọn còn một cảnh" } } });
    expect((await call(c, "task_get", { task: code })).data.task.turns).toHaveLength(2);
    expect((await call(c, "task_list", { employee: "bien-kich" })).data.tasks.map((t: { id: string }) => t.id)).toEqual([code]);

    // The ZIP comes as a signed link (resource_link) that downloads without a key.
    const exp = await call(c, "employee_export", { employee: "bien-kich" });
    expect(exp.links).toHaveLength(1);
    expect(exp.links[0]).toMatchObject({ uri: exp.data.download_url, name: "bien-kich.zip", mimeType: "application/zip" });
    const zip = await rig.req("GET", exp.data.download_url.slice(rig.base.length), { token: null });
    expect(zip.status).toBe(200);
    expect(readZip(zip.body, ZIP_LIMITS).map((e) => e.name)).toContain("files/IDENTITY.md");

    expect((await call(c, "account_list")).data.accounts.filter((a: { available: boolean }) => a.available).map((a: { alias: string }) => a.alias)).toEqual(["Thử B"]);
    const swap = await call(c, "employee_set_account", { employee: "bien-kich", account: "Thử B" });
    expect(swap.isError, swap.text).toBe(false);
    expect(swap.data).toMatchObject({ swap: { status: "done", from_account: "Thử A", to_account: "Thử B" }, employee: { account: "Thử B" } });
    expect(fsOf(B).text("memory/ghi-chu.md")).toBe("Khách thích kết mở\n");

    const t2 = await call(c, "task_create", { employee: "bien-kich", prompt: "Viết cảnh kết", wait_seconds: 20 });
    expect(t2.data.task).toMatchObject({ status: "done", account: "Thử B", result: { text: "Trả lời: Viết cảnh kết" } });
    expect(sent(B)).toEqual(["Viết cảnh kết"]);

    expect((await call(c, "employee_swaps", { employee: "bien-kich" })).data.swaps).toHaveLength(1);
    const snaps = (await call(c, "employee_snapshots", { employee: "bien-kich" })).data.snapshots as { id: string }[];
    expect((await call(c, "employee_restore", { employee: "bien-kich", snapshot_id: snaps[snaps.length - 1].id })).isError).toBe(false);
    expect((await call(c, "employee_update", { employee: "bien-kich", description: "Viết kịch bản ba hồi" })).data.employee.description).toBe("Viết kịch bản ba hồi");

    const refused = await call(c, "employee_delete", { employee: "bien-kich", confirm_name: "sai tên" });
    expect(refused.isError).toBe(true);
    expect(refused.data.error).toMatchObject({ code: "confirmation_required", status: 400 });
    expect((await call(c, "employee_delete", { employee: "bien-kich", confirm_name: "Biên kịch" })).data).toMatchObject({ deleted: true });
    expect((await call(c, "employee_list")).data.employees).toEqual([]);
  }, 60_000);

  it("what REST and MCP return for one task is the same thing", async () => {
    await bienKich();
    const code = (await gen("POST", "/v1/tasks", { json: { employee: "bien-kich", prompt: "Viết một câu thoại" } })).json.task.id as string;
    const rest = (await gen("GET", `/v1/tasks/${code}/wait?timeout=20`)).json.task;
    const viaMcp = (await call(await mcp(rig.gen), "task_get", { task: code })).data.task;
    // Signed links differ by their expiry second only; everything else is one view.
    expect({ ...viaMcp, updated_at: null }).toEqual({ ...rest, updated_at: null });
    const emp = (await gen("GET", "/v1/employees/bien-kich")).json.employee;
    expect((await call(await mcp(rig.gen), "employee_get", { employee: "bien-kich" })).data.employee).toEqual(emp);
  }, 30_000);
});

describe("AC-API-02 what a key may do", () => {
  // [method, path, body?, scope it needs]
  const CASES: [string, string, unknown, "read" | "generate" | "staff"][] = [
    ["GET", "/v1/employees", undefined, "read"],
    ["GET", "/v1/employees/bien-kich", undefined, "read"],
    ["GET", "/v1/tasks", undefined, "read"],
    ["GET", "/v1/tasks/V-0001", undefined, "read"],
    ["GET", "/v1/tasks/V-0001/wait?timeout=0", undefined, "read"],
    ["POST", "/v1/tasks", { employee: "bien-kich", prompt: "x" }, "generate"],
    ["POST", "/v1/tasks/V-0001/messages", { message: "x" }, "generate"],
    ["POST", "/v1/tasks/V-0001/cancel", undefined, "generate"],
    ["POST", "/v1/tasks/V-0001/rerun", undefined, "generate"],
    ["POST", "/v1/employees", { name: "Mới" }, "staff"],
    ["PATCH", "/v1/employees/bien-kich", { description: "x" }, "staff"],
    ["DELETE", "/v1/employees/bien-kich?confirm_name=x", undefined, "staff"],
    ["POST", "/v1/employees/bien-kich/sync", undefined, "staff"],
    ["GET", "/v1/employees/bien-kich/files", undefined, "staff"],
    ["GET", "/v1/employees/bien-kich/files/IDENTITY.md", undefined, "staff"],
    ["PUT", "/v1/employees/bien-kich/files/IDENTITY.md", Buffer.from("x"), "staff"],
    ["GET", "/v1/employees/bien-kich/snapshots", undefined, "staff"],
    ["POST", "/v1/employees/bien-kich/snapshots/s1/restore", undefined, "staff"],
    ["POST", "/v1/employees/bien-kich/account", { account: "Thử B" }, "staff"],
    ["DELETE", "/v1/employees/bien-kich/account", undefined, "staff"],
    ["GET", "/v1/employees/bien-kich/swaps", undefined, "staff"],
    ["POST", "/v1/employees/bien-kich/swaps/w1/retry", undefined, "staff"],
    ["POST", "/v1/employees/bien-kich/swaps/w1/undo", undefined, "staff"],
    ["GET", "/v1/employees/bien-kich/export", undefined, "staff"],
    ["POST", "/v1/employees/bien-kich/export-link", undefined, "staff"],
    ["POST", "/v1/employees/import", Buffer.from("PK"), "staff"],
    ["GET", "/v1/accounts", undefined, "staff"],
  ];
  const RANK = { read: 0, generate: 1, staff: 2 };
  const send = (token: string, [method, p, body]: (typeof CASES)[number]) =>
    rig.req(method, p, { token, ...(Buffer.isBuffer(body) ? { body, headers: { "content-type": "application/octet-stream" } } : body === undefined ? {} : { json: body }) });

  it("a key below the needed permission gets 403 insufficient_scope on every route — before its body is looked at — and nothing happens", async () => {
    await bienKich();
    const before = JSON.stringify([h.staff.list(), h.tasks.list(), fsOf(A).calls.length]);
    for (const c of CASES) {
      for (const [who, token] of [
        ["read", rig.read],
        ["generate", rig.gen],
      ] as const) {
        const r = await send(token, c);
        const label = `${who} key: ${c[0]} ${c[1]}`;
        if (RANK[who] < RANK[c[3]]) {
          expect(r.status, label).toBe(403);
          expect(r.json, label).toMatchObject({ code: "insufficient_scope", status: 403 });
          expect(r.headers["content-type"], label).toContain("application/problem+json");
        } else expect(r.status, label).not.toBe(403);
      }
    }
    // The generate key did give one task and tried the others on V-0001, which is its own: only that is new.
    expect(h.tasks.list().map((t) => t.prompt)).toEqual(["x"]);
    expect(h.staff.list().map((e) => e.name)).toEqual(["Biên kịch"]);
    expect(JSON.parse(before)[0]).toHaveLength(1);
    // A malformed body from a key without the permission is still “not allowed”, not “bad request”.
    expect((await rig.req("POST", "/v1/employees", { token: rig.gen, body: "{not json", headers: { "content-type": "application/json" } })).json.code).toBe("insufficient_scope");
    expect((await rig.req("POST", "/v1/tasks", { token: rig.read, body: "{not json", headers: { "content-type": "application/json" } })).json.code).toBe("insufficient_scope");
  }, 30_000);

  it("the staff key is refused nowhere", async () => {
    await bienKich();
    for (const c of CASES) expect((await send(staffKey, c)).status, `${c[0]} ${c[1]}`).not.toBe(403);
  }, 30_000);

  it("tools/list shows a key only the tools it may call; calling another one is refused with the same words as REST", async () => {
    const want = (scope: "read" | "generate" | "staff") => STAFF_TOOLS.filter((t) => RANK[t.scope] <= RANK[scope]).map((t) => t.name);
    const listed = async (token: string) => (await (await mcp(token)).listTools()).tools.map((t) => t.name).filter((n) => !n.startsWith("muse_"));
    expect(await listed(rig.read)).toEqual(want("read"));
    expect(await listed(rig.gen)).toEqual(want("generate"));
    expect(await listed(staffKey)).toEqual(want("staff"));
    expect(want("read")).toEqual(["employee_list", "employee_get", "task_get", "task_wait", "task_list"]);
    expect(want("generate")).toEqual(["employee_list", "employee_get", "task_create", "task_reply", "task_cancel", "task_rerun", "task_get", "task_wait", "task_list"]);
    expect(toolsFor("2025-11-25", "staff")).toHaveLength(10 + STAFF_TOOLS.length);

    await bienKich();
    const r = await call(await mcp(rig.read), "task_create", { employee: "bien-kich", prompt: "x" });
    expect(r.isError).toBe(true);
    expect(r.data.error).toMatchObject({ code: "insufficient_scope", status: 403 });
    // Wrong arguments from a key without the permission: still “not allowed”.
    const g = await call(await mcp(rig.gen), "employee_file_read", { nonsense: true });
    expect(g.data.error).toMatchObject({ code: "insufficient_scope", status: 403 });
    const rest = await gen("GET", "/v1/employees/bien-kich/files/IDENTITY.md", { headers: { "accept-language": "vi" } });
    const viaMcp = await rig.req("POST", "/mcp", {
      token: rig.gen,
      json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "employee_file_read", arguments: { employee: "bien-kich", path: "IDENTITY.md" } } },
      headers: { accept: "application/json, text/event-stream", "accept-language": "vi", "mcp-protocol-version": "2025-11-25" },
    });
    expect(viaMcp.json.result.structuredContent.error.detail).toBe(rest.json.detail);
    expect(rest.json.detail).toContain("Quản lý nhân viên");
    expect(h.tasks.list()).toEqual([]);
  }, 30_000);
});

describe("AC-API-03 what only the staff permission may see", () => {
  it("file contents, the ZIP and the account list are refused to read/generate keys; no account name is in anything they are sent", async () => {
    await bienKich();
    const code = (await gen("POST", "/v1/tasks", { json: { employee: "bien-kich", prompt: "Viết một câu thoại" } })).json.task.id as string;
    await gen("GET", `/v1/tasks/${code}/wait?timeout=20`);
    // Move once so that task events mention accounts in the staff view.
    seed(B);
    expect((await staff("POST", "/v1/employees/bien-kich/account", { json: { account: "Thử B" } })).json.swap.status).toBe("done");
    await gen("POST", `/v1/tasks/${code}/messages`, { json: { message: "Thêm một câu nữa" } });
    await gen("GET", `/v1/tasks/${code}/wait?timeout=20`);

    const leaks = (body: Buffer) => ["Thử A", "Thử B", A, B].filter((needle) => body.includes(Buffer.from(needle)));
    for (const [who, on] of [
      ["read", read],
      ["generate", gen],
    ] as const) {
      for (const p of ["/v1/employees", "/v1/employees/bien-kich", "/v1/tasks", `/v1/tasks/${code}`, `/v1/tasks/${code}/wait?timeout=0`]) {
        const r = await on("GET", p);
        // The read key gave no task: it sees none (404 for the code, an empty list).
        if (who === "read" && p.includes(code)) expect(r.status, p).toBe(404);
        else expect(r.status, `${who} ${p}`).toBe(200);
        expect(leaks(r.body), `${who} ${p}`).toEqual([]);
      }
      for (const p of ["/v1/employees/bien-kich/files", "/v1/employees/bien-kich/files/IDENTITY.md", "/v1/employees/bien-kich/export", "/v1/accounts", "/v1/employees/bien-kich/snapshots", "/v1/employees/bien-kich/swaps"]) {
        const r = await on("GET", p);
        expect(r.status, `${who} ${p}`).toBe(403);
        expect(r.body.includes(Buffer.from("Tôi là Biên kịch")), `${who} ${p}`).toBe(false);
      }
    }
    const pub = (await gen("GET", "/v1/employees/bien-kich")).json.employee;
    expect(pub).toMatchObject({ handle: "bien-kich", has_account: true });
    for (const k of ["account", "account_trouble", "suggested_account", "files", "bytes", "skills", "skipped_files", "swap_mode"]) expect(pub, k).not.toHaveProperty(k);
    const mine = (await gen("GET", `/v1/tasks/${code}`)).json.task;
    expect(mine).not.toHaveProperty("account");
    expect(mine.turns.every((t: object) => !("account" in t))).toBe(true);
    expect(mine.turns.map((t: { new_conversation: boolean }) => t.new_conversation)).toEqual([false, true]);
    // The staff key sees which account, in the same places.
    const full = (await staff("GET", `/v1/tasks/${code}`)).json.task;
    expect(full.account).toBe("Thử B");
    expect(full.turns.map((t: { account: string }) => t.account)).toEqual(["Thử A", "Thử B"]);
    expect(leaks((await staff("GET", `/v1/tasks/${code}`)).body)).toEqual(["Thử A", "Thử B"]);
    // MCP: the same views.
    const c = await mcp(rig.gen);
    for (const [name, args] of [
      ["employee_list", {}],
      ["employee_get", { employee: "bien-kich" }],
      ["task_get", { task: code }],
      ["task_list", {}],
    ] as const) {
      const r = await c.callTool({ name, arguments: args });
      expect(leaks(Buffer.from(JSON.stringify(r))), name).toEqual([]);
    }
  }, 60_000);

  it("a signed ZIP link dies with the key that made it, cannot be moved to another employee, and expires after ten minutes", async () => {
    await bienKich();
    const other = (await staff("POST", "/v1/employees", { json: { name: "Dựng phim" } })).json.employee.id as string;
    const made = rig.api.createKey("Tạm", "staff");
    const link = (await rig.req("POST", "/v1/employees/bien-kich/export-link", { token: made.token })).json.download_url as string;
    const path = link.slice(rig.base.length);
    expect((await rig.req("GET", path, { token: null })).status).toBe(200);
    // Another employee's id with this signature.
    const moved = path.replace(/\/v1\/employees\/[^/]+\//, `/v1/employees/${other}/`);
    expect((await rig.req("GET", moved, { token: null })).json).toMatchObject({ status: 403, code: "download_expired" });
    // A changed signature.
    expect((await rig.req("GET", path.replace(/sig=.{4}/, "sig=0000"), { token: null })).status).toBe(403);
    // Ten minutes later.
    h.clock.t += 601_000;
    expect((await rig.req("GET", path, { token: null })).status).toBe(403);
    h.clock.t -= 601_000;
    expect((await rig.req("GET", path, { token: null })).status).toBe(200);
    // The key is revoked: its links stop working at once.
    rig.api.revokeKey(made.key.id);
    expect((await rig.req("GET", path, { token: null })).status).toBe(403);
    // A link made by a generate key cannot exist: the route refuses it.
    expect((await gen("POST", "/v1/employees/bien-kich/export-link")).status).toBe(403);
  }, 30_000);
});

describe("AC-API-04 the staff permission of a connected app (OAuth)", () => {
  const cb = "https://connector.test/cb";
  const STAFF_VI = "Quản lý nhân viên: đọc và sửa bộ nhớ, đổi tài khoản";
  const post = (route: string, body: Record<string, string>, lang = "vi") =>
    rig.req("POST", route, { token: null, body: new URLSearchParams(body).toString(), headers: { "content-type": "application/x-www-form-urlencoded", origin: rig.base, "accept-language": lang } });

  /** An agent app registers, asks for `scope`, and the consent page opens in the user's browser. */
  async function begin(scope: string, lang = "vi") {
    const reg = await rig.req("POST", "/oauth/register", { token: null, json: { client_name: `Trợ lý ${opaque(4)}`, redirect_uris: [cb], scope } });
    expect(reg.status, reg.body.toString()).toBe(201);
    const verifier = opaque(32);
    const q = new URLSearchParams({ response_type: "code", client_id: reg.json.client_id, redirect_uri: cb, scope, state: "s1", code_challenge: pkceChallenge(verifier, "S256")!, code_challenge_method: "S256" });
    const seen = new Set(rig.api.oauth.pending().map((x) => x.id));
    const page = await rig.req("GET", `/oauth/authorize?${q}`, { token: null, headers: { "accept-language": lang } });
    expect(page.status, page.body.toString().slice(0, 300)).toBe(200);
    const pending = rig.api.oauth.pending().find((x) => !seen.has(x.id))!;
    return { verifier, html: page.body.toString(), id: pending.id, pairing: pending.pairing, scopes: pending.scopes };
  }
  /** The user types the code and approves; the app swaps its code for tokens. */
  async function approve(s: Awaited<ReturnType<typeof begin>>, extra: Record<string, string> = {}) {
    const out = await post("/oauth/authorize", { authorization_id: s.id, decision: "approve", pairing: s.pairing, ...extra });
    expect(out.status, out.body.toString().slice(0, 300)).toBe(200);
    const link = /<a class="ok" id="continue" href="([^"]+)">/.exec(out.body.toString());
    expect(link, "continue link").not.toBeNull();
    const code = new URL(link![1].replace(/&amp;/g, "&")).searchParams.get("code")!;
    const tok = await post("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: cb, code_verifier: s.verifier });
    expect(tok.status, tok.body.toString()).toBe(200);
    return tok.json as { access_token: string; refresh_token: string; scope: string };
  }
  const words = (scope: string) => scope.split(" ").sort();
  const toolNames = async (token: string) => (await (await mcp(token)).listTools()).tools.map((t) => t.name);

  it("discovery lists the scope; the page shows it as a box of its own, in plain words, not ticked — in the language of the browser", async () => {
    const meta = (await rig.req("GET", "/.well-known/oauth-authorization-server", { token: null })).json;
    expect(meta.scopes_supported).toEqual(["read", "generate", "staff"]);

    const vi = await begin("read generate staff", "vi");
    expect(vi.scopes).toEqual(["read", "generate", "staff"]);
    expect(vi.html).toContain(`<b>${STAFF_VI}</b>`);
    expect(vi.html).toMatch(/<input type="checkbox" id="grant_staff" name="grant_staff" value="1">/);
    expect(vi.html).not.toMatch(/name="grant_staff"[^>]*checked/);
    // “Hủy kết nối” needs no code: the browser must not hold the form back because the code box is empty.
    expect(vi.html).toMatch(/<button class="no" name="decision" value="deny" formnovalidate>/);
    expect(vi.html).not.toMatch(/value="approve"[^>]*formnovalidate/);
    // It is not one more line of the plain list: approving in a hurry does not include it.
    const list = vi.html.split("<ul>")[1].split("</ul>")[0];
    expect(list).not.toContain("Quản lý nhân viên");
    expect(list).toContain(`<li>${tl("vi", SCOPE_LABEL.read)}</li>`);
    expect(list).toContain(`<li>${tl("vi", SCOPE_LABEL.generate)}</li>`);

    const en = await begin("read generate staff", "en");
    expect(en.html).toContain("<b>Manage employees: read and edit their memory, change their account</b>");
    expect(en.html).toContain("Tick this only if you trust this app as you trust yourself.");
    expect(en.html).not.toContain("Quản lý nhân viên");
  });

  it("approved without the tick: the app connects with everything else and can never reach an employee's files — also after a refresh that asks again", async () => {
    await bienKich();
    const s = await begin("read generate staff");
    const tok = await approve(s);
    expect(words(tok.scope)).toEqual(["generate", "read"]);
    expect(rig.api.oauth.context(tok.access_token, rig.base)).toMatchObject({ scope: "generate", oauth: true });
    expect((await as(tok.access_token)("GET", "/v1/employees")).json.employees.map((e: { handle: string }) => e.handle)).toEqual(["bien-kich"]);
    for (const p of ["/v1/accounts", "/v1/employees/bien-kich/files", "/v1/employees/bien-kich/files/IDENTITY.md", "/v1/employees/bien-kich/export"]) {
      const r = await as(tok.access_token)("GET", p);
      expect(r.json, p).toMatchObject({ status: 403, code: "insufficient_scope" });
    }
    const names = await toolNames(tok.access_token);
    expect(names).toContain("task_create");
    expect(names.filter((n) => STAFF_TOOLS.find((t) => t.name === n)?.scope === "staff")).toEqual([]);
    // It can give a task like any generate key.
    const t = await as(tok.access_token)("POST", "/v1/tasks", { json: { employee: "bien-kich", prompt: "Viết một câu thoại" } });
    expect(t.status).toBe(201);
    expect((await as(tok.access_token)("GET", `/v1/tasks/${t.json.task.id}/wait?timeout=20`)).json.task.status).toBe("done");

    const again = await post("/oauth/token", { grant_type: "refresh_token", refresh_token: tok.refresh_token, scope: "read generate staff" });
    expect(again.status, again.body.toString()).toBe(200);
    expect(words(again.json.scope)).toEqual(["generate", "read"]);
    expect((await as(again.json.access_token)("GET", "/v1/accounts")).status).toBe(403);
  }, 30_000);

  it("approved with the tick: the app holds the staff permission, and keeps it across a refresh", async () => {
    await bienKich();
    const s = await begin("read generate staff");
    // A wrong code first: the page comes back with the box still ticked, nothing is granted yet.
    const wrong = await post("/oauth/authorize", { authorization_id: s.id, decision: "approve", pairing: s.pairing === "000000" ? "111111" : "000000", grant_staff: "1" });
    expect(wrong.status).toBe(400);
    expect(wrong.body.toString()).toMatch(/name="grant_staff" value="1" checked/);
    const tok = await approve(s, { grant_staff: "1" });
    expect(words(tok.scope)).toEqual(["generate", "read", "staff"]);
    expect(rig.api.oauth.context(tok.access_token, rig.base)).toMatchObject({ scope: "staff", oauth: true });
    expect((await as(tok.access_token)("GET", "/v1/accounts")).json.accounts.map((a: { alias: string }) => a.alias)).toEqual(["Thử A", "Thử B"]);
    expect((await as(tok.access_token)("GET", "/v1/employees/bien-kich/files/IDENTITY.md")).body.toString("utf8")).toBe(IDENTITY);
    expect((await toolNames(tok.access_token)).filter((n) => !n.startsWith("muse_"))).toEqual(STAFF_TOOLS.map((t) => t.name));
    const again = await post("/oauth/token", { grant_type: "refresh_token", refresh_token: tok.refresh_token });
    expect(words(again.json.scope)).toEqual(["generate", "read", "staff"]);
    expect((await as(again.json.access_token)("GET", "/v1/accounts")).status).toBe(200);
    // Its signed ZIP link works while it is connected and dies when the user removes the app.
    const link = (await as(again.json.access_token)("POST", "/v1/employees/bien-kich/export-link")).json.download_url as string;
    expect((await rig.req("GET", link.slice(rig.base.length), { token: null })).status).toBe(200);
    const app = rig.api.oauth.clients().find((c) => c.scope.includes("staff") && c.activeTokens > 0)!;
    expect(app, "the connected app is listed").toBeDefined();
    rig.api.oauth.revokeClient(app.id);
    expect((await rig.req("GET", link.slice(rig.base.length), { token: null })).status).toBe(403);
    expect((await as(again.json.access_token)("GET", "/v1/accounts")).status).toBe(401);
  }, 30_000);

  it("an app that did not ask for it gets none, whatever the form says", async () => {
    await bienKich();
    const s = await begin("read generate");
    expect(s.html).not.toContain("grant_staff");
    expect(s.html).not.toContain("Quản lý nhân viên");
    const tok = await approve(s, { grant_staff: "1" });
    expect(words(tok.scope)).toEqual(["generate", "read"]);
    expect((await as(tok.access_token)("GET", "/v1/accounts")).json).toMatchObject({ status: 403, code: "insufficient_scope" });
    // An app that asks for staff alone, not ticked: it connects and may only look.
    const only = await begin("staff");
    expect(only.html).toMatch(/name="grant_staff"/);
    const t2 = await approve(only);
    expect(rig.api.oauth.context(t2.access_token, rig.base)).toMatchObject({ scope: "read" });
    expect((await as(t2.access_token)("POST", "/v1/tasks", { json: { employee: "bien-kich", prompt: "x" } })).status).toBe(403);
    expect(h.tasks.list()).toEqual([]);
  }, 30_000);
});

describe("AC-API-05 errors", () => {
  it("are problem+json with a stable code, in the language the call asks for", async () => {
    const vi = await staff("GET", "/v1/employees/khong-co", { headers: { "accept-language": "vi" } });
    expect(vi.status).toBe(404);
    expect(vi.headers["content-type"]).toContain("application/problem+json");
    expect(vi.json).toMatchObject({ status: 404, code: "not_found", detail: "Không còn nhân viên này" });
    expect(vi.json.request_id).toBeTruthy();
    const en = await staff("GET", "/v1/employees/khong-co", { headers: { "accept-language": "en" } });
    expect(en.json).toMatchObject({ status: 404, code: "not_found" });
    expect(en.json.detail).not.toBe(vi.json.detail);
    expect(en.json.detail).toMatch(/employee/i);

    await bienKich();
    expect((await staff("POST", "/v1/employees", { json: { name: "Dựng phim" } })).status).toBe(201);
    // A label of the app follows the language too; names and prompts never change.
    const eVi = (await staff("GET", "/v1/employees/bien-kich", { headers: { "accept-language": "vi" } })).json.employee;
    const eEn = (await staff("GET", "/v1/employees/bien-kich", { headers: { "accept-language": "en" } })).json.employee;
    expect([eVi.name, eEn.name]).toEqual(["Biên kịch", "Biên kịch"]);
    expect(eVi.label).not.toBe(eEn.label);

    const cases: [() => Promise<Res>, number, string][] = [
      [() => staff("POST", "/v1/tasks", { json: { employee: "bien-kich" } }), 400, "invalid_request"],
      [() => staff("POST", "/v1/tasks", { json: { employee: "bien-kich", prompt: "   " } }), 400, "invalid_request"],
      [() => staff("POST", "/v1/tasks", { json: { employee: "khong-co", prompt: "x" } }), 404, "not_found"],
      [() => staff("POST", "/v1/tasks", { body: "x", headers: { "content-type": "text/plain" } }), 415, "unsupported_media_type"],
      [() => staff("GET", "/v1/tasks/V-9999"), 404, "not_found"],
      [() => staff("GET", "/v1/tasks/V-9999/wait?timeout=121"), 400, "invalid_request"],
      // A taken name is a value the form refuses (“Tên đã có”), like any other bad field.
      [() => staff("POST", "/v1/employees", { json: { name: "biên KỊCH" } }), 400, "invalid_request"],
      [() => staff("PATCH", "/v1/employees/bien-kich", { json: { handle: "Có Dấu" } }), 400, "invalid_request"],
      [() => staff("POST", "/v1/employees", { json: { name: "X", nonsense: 1 } }), 400, "invalid_request"],
      [() => staff("GET", "/v1/employees/bien-kich/files/khong-co.md"), 404, "not_found"],
      // A path that climbs out is simply not a file of the profile: nothing outside the stored copy can be named.
      [() => staff("GET", "/v1/employees/bien-kich/files/..%2F..%2Fetc%2Fpasswd"), 404, "not_found"],
      [() => staff("GET", "/v1/employees/bien-kich/files/%2Fetc%2Fpasswd"), 404, "not_found"],
      [() => staff("PUT", "/v1/employees/bien-kich/files/..%2F..%2Fngoai.md", { body: Buffer.from("x") }), 400, "invalid_request"],
      [() => staff("PUT", "/v1/employees/bien-kich/files/workspace/user/x.txt", { body: Buffer.from("x") }), 400, "invalid_request"],
      // Already there: a value that makes no sense. Held by another employee: a conflict that names the holder (AC-EMP-03).
      [() => staff("POST", "/v1/employees/bien-kich/account", { json: { account: "Thử A" } }), 400, "invalid_request"],
      [() => staff("POST", "/v1/employees/dung-phim/account", { json: { account: "Thử A" } }), 409, "conflict"],
      [() => staff("POST", "/v1/employees/bien-kich/account", { json: { account: "Không có" } }), 404, "not_found"],
      [() => staff("POST", "/v1/employees/bien-kich/snapshots/khong-co/restore"), 404, "not_found"],
      [() => staff("POST", "/v1/employees/bien-kich/swaps/khong-co/undo"), 404, "not_found"],
      [() => staff("POST", "/v1/employees/import", { body: Buffer.from("not a zip at all, just words"), headers: { "content-type": "application/zip" } }), 400, "invalid_request"],
      [() => staff("PATCH", "/v1/tasks/V-0001", { json: {} }), 405, "method_not_allowed"],
    ];
    for (const [send, status, code] of cases) {
      const r = await send();
      expect(r.json, `${status} ${code}: ${r.body.toString().slice(0, 200)}`).toMatchObject({ status, code });
      expect(r.status).toBe(status);
      expect(r.headers["content-type"]).toContain("application/problem+json");
    }
    const held = await staff("POST", "/v1/employees/dung-phim/account", { json: { account: "Thử A" } , headers: { "accept-language": "vi" } });
    expect(held.json.detail).toBe("Tài khoản này đang thuộc nhân viên “Biên kịch”");
    expect(h.tasks.list()).toEqual([]);
    expect(h.staff.list().map((e) => [e.name, e.accountAlias])).toEqual([
      ["Biên kịch", "Thử A"],
      ["Dựng phim", null],
    ]);
  }, 30_000);
});

describe("AC-TSK-07 the same request twice", () => {
  it("the same Idempotency-Key and content is the same task (200, Idempotent-Replayed) and is sent to Muse once; other content with that key is 409", async () => {
    await bienKich();
    const body = { employee: "bien-kich", prompt: "Viết ba cảnh mở đầu" };
    const first = await gen("POST", "/v1/tasks", { json: body, headers: { "idempotency-key": "k-1" } });
    expect(first.status).toBe(201);
    expect(first.headers["idempotent-replayed"]).toBeUndefined();
    const again = await gen("POST", "/v1/tasks", { json: body, headers: { "idempotency-key": "k-1" } });
    expect(again.status).toBe(200);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.json.task.id).toBe(first.json.task.id);
    // `request_id` in the body is the same key.
    expect((await gen("POST", "/v1/tasks", { json: { ...body, request_id: "k-1" } })).json.task.id).toBe(first.json.task.id);
    const other = await gen("POST", "/v1/tasks", { json: { ...body, prompt: "Viết cảnh kết" }, headers: { "idempotency-key": "k-1" } });
    expect(other.json).toMatchObject({ status: 409, code: "idempotency_conflict" });
    // Another key's “k-1” is its own.
    const theirs = await staff("POST", "/v1/tasks", { json: body, headers: { "idempotency-key": "k-1" } });
    expect(theirs.status).toBe(201);
    expect(theirs.json.task.id).not.toBe(first.json.task.id);
    // Ten at once with one key: one task.
    const burst = await Promise.all(Array.from({ length: 10 }, () => gen("POST", "/v1/tasks", { json: { employee: "bien-kich", prompt: "Mười lần" }, headers: { "idempotency-key": "k-2" } })));
    expect(new Set(burst.map((r) => r.json.task.id)).size).toBe(1);
    expect(burst.filter((r) => r.status === 201)).toHaveLength(1);
    await gen("GET", `/v1/tasks/${burst[0].json.task.id}/wait?timeout=20`);
    await staff("GET", `/v1/tasks/${theirs.json.task.id}/wait?timeout=20`);
    await gen("GET", `/v1/tasks/${first.json.task.id}/wait?timeout=20`);
    expect(h.tasks.list()).toHaveLength(3);
    expect(sent(A).sort()).toEqual(["Mười lần", "Viết ba cảnh mở đầu", "Viết ba cảnh mở đầu"]);
  }, 60_000);
});

describe("AC-TSK-11 whose tasks a key sees", () => {
  it("only the ones it gave; another key's code is 404 like a code that does not exist — to read, reply, cancel, rerun and wait; the staff key sees all", async () => {
    await bienKich();
    const agentB = rig.api.createKey("Agent khác", "generate").token;
    const mine = (await gen("POST", "/v1/tasks", { json: { employee: "bien-kich", prompt: "Của A" } })).json.task.id as string;
    const theirs = (await rig.req("POST", "/v1/tasks", { token: agentB, json: { employee: "bien-kich", prompt: "Của B" } })).json.task.id as string;
    await gen("GET", `/v1/tasks/${mine}/wait?timeout=20`);
    await rig.req("GET", `/v1/tasks/${theirs}/wait?timeout=20`, { token: agentB });

    expect((await gen("GET", "/v1/tasks")).json.tasks.map((t: { id: string }) => t.id)).toEqual([mine]);
    expect((await rig.req("GET", "/v1/tasks", { token: agentB })).json.tasks.map((t: { id: string }) => t.id)).toEqual([theirs]);
    expect((await read("GET", "/v1/tasks")).json.tasks).toEqual([]);
    expect((await staff("GET", "/v1/tasks")).json.tasks.map((t: { id: string }) => t.id).sort()).toEqual([mine, theirs].sort());
    expect((await staff("GET", `/v1/tasks/${theirs}`)).json.task.given_by).toBe("Agent khác");

    const missing = await gen("GET", "/v1/tasks/V-9999");
    for (const r of [
      await gen("GET", `/v1/tasks/${theirs}`),
      await gen("GET", `/v1/tasks/${theirs}/wait?timeout=0`),
      await gen("POST", `/v1/tasks/${theirs}/messages`, { json: { message: "chen vào" } }),
      await gen("POST", `/v1/tasks/${theirs}/cancel`),
      await gen("POST", `/v1/tasks/${theirs}/rerun`),
    ]) {
      expect(r.status).toBe(404);
      expect({ ...r.json, request_id: "" }).toEqual({ ...missing.json, request_id: "" });
    }
    expect((await call(await mcp(rig.gen), "task_get", { task: theirs })).data.error).toMatchObject({ code: "not_found", status: 404 });
    expect(h.tasks.get(theirs)).toMatchObject({ state: "done", turnCount: 1 });
    // Filters and pages.
    expect((await staff("GET", "/v1/tasks?status=done&limit=1")).json).toMatchObject({ tasks: [{ id: theirs }], next_before: theirs });
    expect((await staff("GET", `/v1/tasks?before=${theirs}`)).json).toMatchObject({ tasks: [{ id: mine }], next_before: null });
    expect((await staff("GET", "/v1/tasks?status=running")).json.tasks).toEqual([]);
    expect((await staff("GET", "/v1/tasks?employee=bien-kich&status=done")).json.tasks).toHaveLength(2);
    // A name that never existed is an empty list, not an error (a deleted employee keeps its tasks).
    expect((await staff("GET", "/v1/tasks?employee=khong-co")).json).toEqual({ tasks: [], next_before: null });
    expect((await staff("GET", "/v1/tasks?status=nonsense")).status).toBe(400);
  }, 60_000);
});

describe("AC-TSK-12 waiting for the result", () => {
  it("answers at once for an ended task, as soon as a running one ends, and with the current state (200) when the time is up", async () => {
    await bienKich();
    h.gwCfg(A).completeMs = 600;
    const code = (await gen("POST", "/v1/tasks", { json: { employee: "bien-kich", prompt: "Chậm một chút" } })).json.task.id as string;
    const t0 = Date.now();
    const short = await gen("GET", `/v1/tasks/${code}/wait?timeout=0`);
    expect(short.status).toBe(200);
    expect(short.json.timed_out).toBe(true);
    expect(["queued", "running"]).toContain(short.json.task.status);
    expect(Date.now() - t0).toBeLessThan(500);
    const long = await gen("GET", `/v1/tasks/${code}/wait?timeout=30`);
    expect(long.json).toMatchObject({ timed_out: false, task: { status: "done", result: { text: "Trả lời: Chậm một chút" } } });
    expect(long.ms).toBeLessThan(15_000);
    const t1 = Date.now();
    expect((await gen("GET", `/v1/tasks/${code}/wait?timeout=30`)).json).toMatchObject({ timed_out: false, task: { status: "done" } });
    expect(Date.now() - t1).toBeLessThan(500);
    // The limits of `timeout`.
    expect((await gen("GET", `/v1/tasks/${code}/wait?timeout=120`)).status).toBe(200);
    expect((await gen("GET", `/v1/tasks/${code}/wait?timeout=121`)).status).toBe(400);
    expect((await gen("GET", `/v1/tasks/${code}/wait?timeout=-1`)).status).toBe(400);
    expect((await gen("GET", `/v1/tasks/${code}/wait?timeout=abc`)).status).toBe(400);
  }, 60_000);

  it("a cancel ends the wait of everyone waiting; a waiting task that was cancelled never reaches Muse", async () => {
    await bienKich();
    h.repo.updateAccount(A, { state: "paused" });
    const code = (await gen("POST", "/v1/tasks", { json: { employee: "bien-kich", prompt: "Không bao giờ gửi" } })).json.task.id as string;
    const waits = [gen("GET", `/v1/tasks/${code}/wait?timeout=30`), staff("GET", `/v1/tasks/${code}/wait?timeout=30`)];
    await new Promise((r) => setTimeout(r, 100));
    const cancelled = await gen("POST", `/v1/tasks/${code}/cancel`);
    expect(cancelled.json.task).toMatchObject({ status: "cancelled", actions: ["rerun"] });
    for (const w of await Promise.all(waits)) expect(w.json).toMatchObject({ timed_out: false, task: { status: "cancelled" } });
    expect((await gen("POST", `/v1/tasks/${code}/cancel`)).json).toMatchObject({ status: 409, code: "conflict" });
    expect(sent(A)).toEqual([]);
  }, 30_000);
});

describe("ZIP in and out", () => {
  it("an exported employee imports as a new one with the same files and no account; a taken name is numbered, a chosen name must be free", async () => {
    await bienKich();
    const zip = (await staff("GET", "/v1/employees/bien-kich/export")).body;
    const headers = { "content-type": "application/zip" };
    // No name given: the package's own name, numbered because “Biên kịch” is here already.
    const auto = await staff("POST", "/v1/employees/import", { body: zip, headers });
    expect(auto.status, auto.body.toString()).toBe(201);
    expect(auto.json.employee).toMatchObject({ name: "Biên kịch (2)", handle: "bien-kich-2", has_account: false, account: null, status: "needs_account", files: 3 });
    // A name the caller chose and that is taken: refused, nothing is made.
    const taken = await staff("POST", `/v1/employees/import?name=${encodeURIComponent("Biên kịch")}`, { body: zip, headers });
    expect(taken.json).toMatchObject({ status: 400, code: "invalid_request" });
    const imp = await staff("POST", `/v1/employees/import?name=${encodeURIComponent("Dựng phim")}`, { body: zip, headers });
    expect(imp.status, imp.body.toString()).toBe(201);
    expect(imp.json.employee).toMatchObject({ name: "Dựng phim", handle: "dung-phim", has_account: false, account: null, status: "needs_account", files: 3 });
    expect(imp.headers.location).toBe(`/v1/employees/${imp.json.employee.id}`);
    expect((await staff("GET", "/v1/employees/dung-phim/files/IDENTITY.md")).body.toString("utf8")).toBe(IDENTITY);
    expect((await staff("GET", "/v1/employees")).json.employees.map((e: { name: string }) => e.name)).toEqual(["Biên kịch", "Biên kịch (2)", "Dựng phim"]);
    // A broken package makes nothing.
    const cut = await staff("POST", "/v1/employees/import", { body: zip.subarray(0, zip.length - 40), headers });
    expect(cut.json).toMatchObject({ status: 400, code: "invalid_request" });
    expect((await staff("GET", "/v1/employees")).json.employees).toHaveLength(3);
    // No account yet: a task waits, it does not fail.
    const t = (await staff("POST", "/v1/tasks", { json: { employee: "dung-phim", prompt: "Chờ tài khoản" } })).json.task;
    const parked = (await staff("GET", `/v1/tasks/${t.id}/wait?timeout=0`, { headers: { "accept-language": "vi" } })).json;
    expect(parked).toMatchObject({ timed_out: true, task: { status: "waiting_account", note: "Nhân viên chưa có tài khoản", error: null } });
    expect((await staff("POST", `/v1/tasks/${t.id}/cancel`)).json.task.status).toBe("cancelled");
  }, 30_000);
});

describe("AC-TSK-11 what an employee's card says about its tasks", () => {
  it("names the task it is working on only to the key that gave it and to the staff permission; how busy it is, everyone may know", async () => {
    await bienKich();
    h.gwCfg(A).completeMs = 1500;
    const agentB = rig.api.createKey("Agent khác", "generate").token;
    const theirs = (await rig.req("POST", "/v1/tasks", { token: agentB, json: { employee: "bien-kich", prompt: "Kế hoạch ra mắt mật — chỉ B biết" } })).json.task.id as string;
    for (let i = 0; i < 200 && h.tasks.get(theirs).state !== "running"; i++) await new Promise((r) => setTimeout(r, 10));
    expect(h.tasks.get(theirs).state).toBe("running");

    const card = (r: Res, list: boolean) => (list ? r.json.employees[0] : r.json.employee);
    for (const p of ["/v1/employees", "/v1/employees/bien-kich"]) {
      const list = p === "/v1/employees";
      for (const [who, on] of [
        ["read", read],
        ["generate", gen],
      ] as const) {
        const r = await on("GET", p);
        expect(card(r, list), `${who} ${p}`).toMatchObject({ current_task: null, open_tasks: 1, running_tasks: 1 });
        expect(r.body.includes(Buffer.from(theirs)), `${who} ${p}`).toBe(false);
        expect(r.body.includes(Buffer.from("ra mắt mật")), `${who} ${p}`).toBe(false);
      }
      expect(card(await rig.req("GET", p, { token: agentB }), list).current_task).toMatchObject({ id: theirs, status: "running" });
      expect(card(await staff("GET", p), list).current_task).toMatchObject({ id: theirs, status: "running" });
    }
    const overMcp = await call(await mcp(rig.gen), "employee_list");
    expect(overMcp.text.includes(theirs)).toBe(false);
    expect(JSON.stringify(overMcp.data).includes("ra mắt mật")).toBe(false);

    // The other agent gives one too: each now sees its own as the current task, never the other's.
    const mine = (await gen("POST", "/v1/tasks", { json: { employee: "bien-kich", prompt: "Của A" } })).json.task.id as string;
    expect((await gen("GET", "/v1/employees/bien-kich")).json.employee.current_task.id).toBe(mine);
    expect((await rig.req("GET", "/v1/employees/bien-kich", { token: agentB })).json.employee.current_task.id).toBe(theirs);
    await rig.req("GET", `/v1/tasks/${theirs}/wait?timeout=20`, { token: agentB });
    await gen("GET", `/v1/tasks/${mine}/wait?timeout=20`);
  }, 60_000);
});

describe("AC-API-03 a signed ZIP link is counted before it costs anything", () => {
  it("a link used faster than its key may call is turned away (429) before a single file is read or packed", async () => {
    await bienKich();
    const made = rig.api.createKey("Tạm", "staff");
    const link = (await rig.req("POST", "/v1/employees/bien-kich/export-link", { token: made.token })).json.download_url as string;
    const path = link.slice(rig.base.length);
    let packed = 0;
    const real = h.staff.exportZip.bind(h.staff);
    h.staff.exportZip = ((...a: Parameters<typeof real>) => {
      packed++;
      return real(...a);
    }) as typeof h.staff.exportZip;
    expect((await rig.req("GET", path, { token: null })).status).toBe(200);
    expect(packed).toBe(1);
    // Use up what the key may read in a burst (the clock of the test does not move, so nothing is given back).
    let spent = 0;
    while (spent < 200 && (await rig.req("GET", "/v1/employees", { token: made.token })).status === 200) spent++;
    expect(spent).toBeLessThan(200);
    const fsCalls = fsOf(A).calls.length;
    const late = await rig.req("GET", path, { token: null });
    expect(late.status).toBe(429);
    expect(late.json.code).toBe("rate_limited");
    expect(packed).toBe(1);
    expect(fsOf(A).calls.length).toBe(fsCalls);
  }, 60_000);
});
