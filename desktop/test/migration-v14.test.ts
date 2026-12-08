import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MigrationError, openDatabase, readSchemaVersion, SCHEMA_VERSION } from "../src/main/db";
import { Repo } from "../src/main/repo";
import { sqlite } from "./helpers";

// Store v13 → v14 (round 6, structured return contract): jobs gain error_details (JSON JobErrorDetails — the
// classified facts of a failure) and tool_route; extend_chains gain tool_route. NULL on pre-contract rows
// reads back as “no details” and the default route "builtin".

type Db = import("node:sqlite").DatabaseSync;

function v13Store(seed: (db: Db) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-v13-"));
  const file = path.join(dir, "data", "muse.sqlite");
  const backups = path.join(dir, "backups");
  const v13 = openDatabase(sqlite, file, backups, { targetVersion: 13 });
  seed(v13.db);
  v13.db.close();
  return { dir, file, backups };
}

function seedV13(db: Db) {
  db.prepare("INSERT INTO jobs(id,kind,mode,prompt,account_pref,state,created_at,updated_at,rev) VALUES(?,?,?,?,?,?,?,?,?)").run("j1", "video", "text", "đi tới cửa", "auto", "failed", 1, 1, 10);
  db.prepare("INSERT INTO extend_chains(id,account_id,root_asset_id,mode,directive,plan,max_steps,steps_done,status,priority,created_at,updated_at,rev) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run("c1", null, "a1", "directive", "đi tiếp", '{"type":"steps","value":2}', 6, 0, "running", 0, 1, 1, 10);
}

describe("store schema 13 → 14", () => {
  it("backs up first, adds the three columns, and keeps every row (old rows read the defaults)", () => {
    expect(SCHEMA_VERSION).toBe(15);
    const { file, backups } = v13Store(seedV13);
    const v14 = openDatabase(sqlite, file, backups);
    expect(v14.migratedFrom).toBe(13);
    expect(path.basename(v14.backupPath!)).toMatch(/^before-v15-from-v13-\d+\.sqlite$/);
    expect(readSchemaVersion(v14.db)).toBe(15);
    const jobCols = (v14.db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[]).map((c) => c.name);
    expect(jobCols).toContain("error_details");
    expect(jobCols).toContain("tool_route");
    const chainCols = (v14.db.prepare("PRAGMA table_info(extend_chains)").all() as { name: string }[]).map((c) => c.name);
    expect(chainCols).toContain("tool_route");
    const repo = new Repo(v14.db);
    // Rows written by the old build: no stored failure facts, the default tool route.
    expect(repo.getJob("j1")).toMatchObject({ errorDetails: null, toolRoute: "builtin" });
    expect(repo.getChain("c1")).toMatchObject({ toolRoute: "builtin" });
    // The new fields round-trip.
    repo.updateJob("j1", { errorDetails: { stage: "collect", manifest: "missing", replyClass: "text_only" } }, 2);
    expect(repo.getJob("j1")!.errorDetails).toMatchObject({ stage: "collect", manifest: "missing", replyClass: "text_only" });
    const made = repo.insertJob({ batchId: null, kind: "video", mode: "text", prompt: "x", referenceIds: [], toolRoute: "muse4ai", accountPref: "auto", state: "queued", priority: 0, clientRequestId: null, now: 5 });
    expect(repo.getJob(made.id)).toMatchObject({ toolRoute: "muse4ai", errorDetails: null });
    v14.db.close();
  });

  it("a build that only knows v13 refuses the v14 store", () => {
    const { file, backups } = v13Store(seedV13);
    openDatabase(sqlite, file, backups).db.close();
    let err: unknown;
    try {
      openDatabase(sqlite, file, backups, { targetVersion: 13 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MigrationError);
    expect((err as Error).message).toBe("Dữ liệu thuộc phiên bản mới hơn (v15) so với app (v13)");
    const raw = new sqlite.DatabaseSync(file, { readOnly: true });
    expect(readSchemaVersion(raw)).toBe(15);
    raw.close();
  });
});
