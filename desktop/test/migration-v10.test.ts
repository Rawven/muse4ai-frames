import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MigrationError, openDatabase, readSchemaVersion } from "../src/main/db";
import { Repo } from "../src/main/repo";
import { sqlite } from "./helpers";

// Store v9 → v10: one additive column (jobs.exec_pref) for the caller-demanded execution path
// (API `execution_path`). NULL = not demanded; rows written by the old build read back with no demand.

type Db = import("node:sqlite").DatabaseSync;

function v9Store(seed: (db: Db) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-v9-"));
  const file = path.join(dir, "data", "muse.sqlite");
  const backups = path.join(dir, "backups");
  const v9 = openDatabase(sqlite, file, backups, { targetVersion: 9 });
  seed(v9.db);
  v9.db.close();
  return { dir, file, backups };
}

function seedV9(db: Db) {
  const job = db.prepare("INSERT INTO jobs(id,kind,mode,prompt,reference_ids,state,account_pref,priority,created_at,updated_at,rev) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  job.run("j1", "video", "reference", "biển lúc bình minh", '["r1"]', "completed", "auto", 0, 1, 1, 10);
  job.run("j2", "image", "text", "một tách cà phê", "[]", "completed", "auto", 0, 2, 2, 11);
}

describe("store schema 9 → 10", () => {
  it("backs up first, adds only jobs.exec_pref, and keeps every row", () => {
    const { file, backups } = v9Store(seedV9);
    const v10 = openDatabase(sqlite, file, backups, { targetVersion: 10 });
    expect(v10.migratedFrom).toBe(9);
    expect(path.basename(v10.backupPath!)).toMatch(/^before-v10-from-v9-\d+\.sqlite$/);
    expect(readSchemaVersion(v10.db)).toBe(10);
    const cols = (v10.db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("exec_pref");
    const repo = new Repo(v10.db);
    // Rows written by the old build read back with no path demanded.
    expect(repo.getJob("j1")).toMatchObject({ mode: "reference", execPref: null });
    expect(repo.getJob("j2")).toMatchObject({ mode: "text", execPref: null });
    // The new column stores a demanded path (raw SQL: this test pins the v10 store, while the current
    // Repo.insertJob already writes the v11 column too).
    v10.db.prepare("INSERT INTO jobs(id,kind,mode,prompt,reference_ids,exec_pref,state,account_pref,priority,created_at,updated_at,rev) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
      .run("j3", "video", "text", "đi tới cánh cửa", "[]", "http", "queued", "auto", 0, 5, 5, 12);
    expect(repo.getJob("j3")).toMatchObject({ mode: "text", execPref: "http" });
    v10.db.close();
  });

  it("a build that only knows v9 refuses the v10 store", () => {
    const { file, backups } = v9Store(seedV9);
    openDatabase(sqlite, file, backups, { targetVersion: 10 }).db.close();
    let err: unknown;
    try {
      openDatabase(sqlite, file, backups, { targetVersion: 9 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MigrationError);
    expect((err as Error).message).toBe("Dữ liệu thuộc phiên bản mới hơn (v10) so với app (v9)");
    const raw = new sqlite.DatabaseSync(file, { readOnly: true });
    expect(readSchemaVersion(raw)).toBe(10);
    raw.close();
  });
});
