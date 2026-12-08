import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MigrationError, openDatabase, readSchemaVersion, SCHEMA_VERSION } from "../src/main/db";
import { Repo } from "../src/main/repo";
import { sqlite } from "./helpers";

// Store v8 → v9: one additive column (jobs.duration_s) for the caller-set video length. The 'frames' mode needs
// no column — jobs.mode is TEXT and reference_ids already holds the two frames in role order.

type Db = import("node:sqlite").DatabaseSync;

function v8Store(seed: (db: Db) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-v8-"));
  const file = path.join(dir, "data", "muse.sqlite");
  const backups = path.join(dir, "backups");
  const v8 = openDatabase(sqlite, file, backups, { targetVersion: 8 });
  seed(v8.db);
  v8.db.close();
  return { dir, file, backups };
}

function seedV8(db: Db) {
  const job = db.prepare("INSERT INTO jobs(id,kind,mode,prompt,reference_ids,state,account_pref,priority,created_at,updated_at,rev) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  job.run("j1", "video", "reference", "biển lúc bình minh", '["r1"]', "completed", "auto", 0, 1, 1, 10);
  job.run("j2", "image", "text", "một tách cà phê", "[]", "completed", "auto", 0, 2, 2, 11);
}

describe("store schema 8 → 9", () => {
  it("backs up first, adds only jobs.duration_s, and keeps every row", () => {
    expect(SCHEMA_VERSION).toBe(9);
    const { file, backups } = v8Store(seedV8);
    const v9 = openDatabase(sqlite, file, backups);
    expect(v9.migratedFrom).toBe(8);
    expect(path.basename(v9.backupPath!)).toMatch(/^before-v9-from-v8-\d+\.sqlite$/);
    expect(readSchemaVersion(v9.db)).toBe(9);
    const cols = (v9.db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("duration_s");
    const repo = new Repo(v9.db);
    // Rows written by the old build read back with no duration requested.
    expect(repo.getJob("j1")).toMatchObject({ mode: "reference", durationSeconds: null });
    expect(repo.getJob("j2")).toMatchObject({ mode: "text", durationSeconds: null });
    // A frames job with a requested length round-trips through the store.
    const made = repo.insertJob({ batchId: null, kind: "video", mode: "frames", prompt: "đi tới cánh cửa", referenceIds: ["r1", "r2"], durationSeconds: 6, accountPref: "auto", state: "queued", priority: 0, clientRequestId: null, now: 5 });
    expect(repo.getJob(made.id)).toMatchObject({ mode: "frames", referenceIds: ["r1", "r2"], durationSeconds: 6 });
    v9.db.close();
  });

  it("a build that only knows v8 refuses the v9 store", () => {
    const { file, backups } = v8Store(seedV8);
    openDatabase(sqlite, file, backups).db.close();
    let err: unknown;
    try {
      openDatabase(sqlite, file, backups, { targetVersion: 8 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MigrationError);
    expect((err as Error).message).toBe("Dữ liệu thuộc phiên bản mới hơn (v9) so với app (v8)");
    const raw = new sqlite.DatabaseSync(file, { readOnly: true });
    expect(readSchemaVersion(raw)).toBe(9);
    raw.close();
  });
});
