import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MigrationError, openDatabase, readSchemaVersion, SCHEMA_VERSION } from "../src/main/db";
import { Repo } from "../src/main/repo";
import { sqlite } from "./helpers";

// Store v10 → v11: one additive column (jobs.aspect_ratio) for the caller-set video aspect ratio
// (API `aspect_ratio`). NULL = not requested; rows written by the old build read back with no ratio.

type Db = import("node:sqlite").DatabaseSync;

function v10Store(seed: (db: Db) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-v10-"));
  const file = path.join(dir, "data", "muse.sqlite");
  const backups = path.join(dir, "backups");
  const v10 = openDatabase(sqlite, file, backups, { targetVersion: 10 });
  seed(v10.db);
  v10.db.close();
  return { dir, file, backups };
}

function seedV10(db: Db) {
  const job = db.prepare("INSERT INTO jobs(id,kind,mode,prompt,reference_ids,state,account_pref,priority,created_at,updated_at,rev) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  job.run("j1", "video", "reference", "biển lúc bình minh", '["r1"]', "completed", "auto", 0, 1, 1, 10);
  job.run("j2", "image", "text", "một tách cà phê", "[]", "completed", "auto", 0, 2, 2, 11);
}

describe("store schema 10 → 11", () => {
  it("backs up first, adds only jobs.aspect_ratio, and keeps every row", () => {
    expect(SCHEMA_VERSION).toBe(11);
    const { file, backups } = v10Store(seedV10);
    const v11 = openDatabase(sqlite, file, backups);
    expect(v11.migratedFrom).toBe(10);
    expect(path.basename(v11.backupPath!)).toMatch(/^before-v11-from-v10-\d+\.sqlite$/);
    expect(readSchemaVersion(v11.db)).toBe(11);
    const cols = (v11.db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("aspect_ratio");
    const repo = new Repo(v11.db);
    // Rows written by the old build read back with no ratio requested.
    expect(repo.getJob("j1")).toMatchObject({ mode: "reference", aspectRatio: null });
    expect(repo.getJob("j2")).toMatchObject({ mode: "text", aspectRatio: null });
    // A job with a requested ratio round-trips through the store.
    const made = repo.insertJob({ batchId: null, kind: "video", mode: "text", prompt: "đi tới cánh cửa", referenceIds: [], aspectRatio: "16:9", accountPref: "auto", state: "queued", priority: 0, clientRequestId: null, now: 5 });
    expect(repo.getJob(made.id)).toMatchObject({ mode: "text", aspectRatio: "16:9" });
    v11.db.close();
  });

  it("a build that only knows v10 refuses the v11 store", () => {
    const { file, backups } = v10Store(seedV10);
    openDatabase(sqlite, file, backups).db.close();
    let err: unknown;
    try {
      openDatabase(sqlite, file, backups, { targetVersion: 10 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MigrationError);
    expect((err as Error).message).toBe("Dữ liệu thuộc phiên bản mới hơn (v11) so với app (v10)");
    const raw = new sqlite.DatabaseSync(file, { readOnly: true });
    expect(readSchemaVersion(raw)).toBe(11);
    raw.close();
  });
});
