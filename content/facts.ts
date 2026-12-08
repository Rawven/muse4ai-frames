import type { L } from "./types";

/**
 * Facts the guide states as numbers or names (R3-CNT.5). The desktop test
 * `desktop/test/content-facts.test.ts` checks each one against the app's own
 * source so the guide cannot drift from the product.
 */
export const FACTS = {
  productName: "Muse4AI",
  productId: "muse4ai",
  tagline: {
    en: "AI agent bridge — works with Muse",
    vi: "Cầu nối AI agent — dùng được với Muse",
  } satisfies L,
  /** Version the guide and screenshots describe. */
  appVersion: "2.0.0-beta.24",
  apiDefaultPort: 47821,
  mcpPath: "/mcp",
  restBase: "/v1",
  localMcpUrl: "http://127.0.0.1:47821/mcp",
  localRestUrl: "http://127.0.0.1:47821/v1",
  placeholderKey: "msk_YOUR_KEY",
  /** API keys start with this prefix. */
  keyPrefix: "msk_",
  installDir: "%LOCALAPPDATA%\\Programs\\Muse4AI",
  dataDir: "%APPDATA%\\MuseStudio",
  windows: { en: "Windows 10 or 11, 64-bit", vi: "Windows 10 hoặc 11, bản 64-bit" } satisfies L,
  mcpTools: [
    "muse_status",
    "muse_generate",
    "muse_chat",
    "muse_get_job",
    "muse_list_jobs",
    "muse_cancel_job",
    "muse_approve_job",
    "muse_extend_video",
    "muse_get_extend",
    "muse_delete_output",
    "muse_quota",
  ] as const,
  /** First version whose API can move an output to the trash (`muse_delete_output`, DELETE /v1/assets/{id}) — Build 4.1. */
  deleteOutputSince: "2.1.0-beta.2",
  /** Measured on real Muse outputs: 5 clips of 8.0 s (02/11 03:52 UTC, research S25) and 11 clips of 10.0 s (02/11 12:09 UTC, P5 ledger). */
  media: {
    videoSeconds: "8–10",
    videoWidth: 1280,
    videoHeight: 720,
    videoCodec: "H.264 + AAC",
    imageFormat: "WEBP",
    imageWidth: 1920,
    imageHeight: 1280,
  },
  /** Extend chains (desktop MUSE_EXTEND_MAX_STEPS / validateMuseExtend; live 03/11: 10 s → 20.04 s in one step). */
  extend: {
    maxSteps: 6,
    maxSeconds: 60,
    stepSeconds: 10,
  },
  museTermsUrl: "https://muse.ai/terms?locale=en_US",
  /**
   * Build 4.0 — Muse employees. `desktop/test/staff-docs.test.ts` checks every value against the app's own source
   * (routes, tools, scopes, limits, command line), so the guide and the agent skill cannot drift from the product.
   */
  staff: {
    /** First version that has employees. */
    since: "2.1.0-beta.1",
    /** The handle and the task code the examples use (the first task of a fresh install is V-0001). */
    sampleHandle: "scriptwriter",
    sampleTask: "V-0001",
    taskCodeExample: "V-0012",
    scopes: ["read", "generate", "staff"],
    promptMax: 32000,
    titleMax: 120,
    /** Tasks one employee works on at once = the "parallel jobs" setting of its account. */
    concurrentDefault: 10,
    concurrentMax: 20,
    waitDefaultSeconds: 50,
    waitMaxSeconds: 120,
    requestIdMax: 100,
    exportLinkMinutes: 10,
    fileMaxMiB: 4,
    profileMaxFiles: 2000,
    profileMaxMiB: 64,
    summaryMax: 6000,
    snapshotsKept: 30,
    swapSteps: 7,
    /** Per API key: unfinished tasks it may have open, and waits it may hold at once. */
    openTasksPerKey: 400,
    waitsPerKey: 40,
    importMaxMB: 80,
    /** Every REST route of employees and tasks with its MCP tool (null = REST only) and the scope it needs. */
    operations: [
      { rest: "GET /v1/employees", tool: "employee_list", scope: "read" },
      { rest: "GET /v1/employees/{ref}", tool: "employee_get", scope: "read" },
      { rest: "POST /v1/tasks", tool: "task_create", scope: "generate" },
      { rest: "GET /v1/tasks/{code}/wait", tool: "task_wait", scope: "read" },
      { rest: "GET /v1/tasks/{code}", tool: "task_get", scope: "read" },
      { rest: "GET /v1/tasks", tool: "task_list", scope: "read" },
      { rest: "POST /v1/tasks/{code}/messages", tool: "task_reply", scope: "generate" },
      { rest: "POST /v1/tasks/{code}/cancel", tool: "task_cancel", scope: "generate" },
      { rest: "POST /v1/tasks/{code}/rerun", tool: "task_rerun", scope: "generate" },
      { rest: "POST /v1/employees", tool: "employee_create", scope: "staff" },
      { rest: "POST /v1/employees/import", tool: null, scope: "staff" },
      { rest: "PATCH /v1/employees/{ref}", tool: "employee_update", scope: "staff" },
      { rest: "DELETE /v1/employees/{ref}", tool: "employee_delete", scope: "staff" },
      { rest: "POST /v1/employees/{ref}/sync", tool: "employee_sync", scope: "staff" },
      { rest: "GET /v1/employees/{ref}/files", tool: "employee_files", scope: "staff" },
      { rest: "GET /v1/employees/{ref}/files/{path}", tool: "employee_file_read", scope: "staff" },
      { rest: "PUT /v1/employees/{ref}/files/{path}", tool: "employee_file_write", scope: "staff" },
      { rest: "GET /v1/employees/{ref}/snapshots", tool: "employee_snapshots", scope: "staff" },
      { rest: "POST /v1/employees/{ref}/snapshots/{id}/restore", tool: "employee_restore", scope: "staff" },
      { rest: "GET /v1/accounts", tool: "account_list", scope: "staff" },
      { rest: "POST /v1/employees/{ref}/account", tool: "employee_set_account", scope: "staff" },
      { rest: "DELETE /v1/employees/{ref}/account", tool: "employee_set_account", scope: "staff" },
      { rest: "GET /v1/employees/{ref}/swaps", tool: "employee_swaps", scope: "staff" },
      { rest: "POST /v1/employees/{ref}/swaps/{id}/retry", tool: "employee_swap_retry", scope: "staff" },
      { rest: "POST /v1/employees/{ref}/swaps/{id}/undo", tool: "employee_swap_undo", scope: "staff" },
      { rest: "POST /v1/employees/{ref}/export-link", tool: "employee_export", scope: "staff" },
      { rest: "GET /v1/employees/{ref}/export", tool: null, scope: "staff" },
    ],
    /** Commands of the `muse4ai` command line, in the order its help lists them. */
    cliCommands: ["status", "employees", "employee", "tasks", "task", "accounts", "assign", "reply", "wait", "cancel", "rerun", "sync", "files", "cat", "export", "import", "swap", "login", "logout"],
    cliDefaultUrl: "http://127.0.0.1:47821",
    cliEnvKey: "MUSE4AI_KEY",
    cliEnvUrl: "MUSE4AI_URL",
  },
  /** Build 4.0 — the experimental Linux build (desktop/scripts/package-linux.mjs, desktop/linux/README.txt). */
  linux: {
    archive: "Muse4AI-<version>-linux-x64.tar.gz",
    dataDir: "~/.config/MuseStudio",
    cliDir: "~/.local/bin",
    requires: { en: "64-bit Linux with glibc (Ubuntu 22.04+, Debian 12+, Fedora 39+ and the like)", vi: "Linux 64-bit dùng glibc (Ubuntu 22.04+, Debian 12+, Fedora 39+ và tương tự)" } satisfies L,
  },
} as const;

export type McpToolName = (typeof FACTS.mcpTools)[number];
export type StaffOperation = (typeof FACTS.staff.operations)[number];
export type StaffRest = StaffOperation["rest"];
