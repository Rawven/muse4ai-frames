import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MigrationError, openDatabase, readSchemaVersion, SCHEMA_VERSION } from "../src/main/db";
import { Repo } from "../src/main/repo";
import { sqlite } from "./helpers";

// Store v11 → v12: two additive columns (jobs.characters, jobs.pov_lock) for the caller-named character table
// and the POV discipline flag (API `characters` / `pov_lock`). NULL/0 = not requested; rows written by the old
// build read back with no characters and no POV lock.

type Db = import("node:sqlite").DatabaseSync;

function v11Store(seed: (db: Db) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-v11-"));
  const file = path.join(dir, "data", "muse.sqlite");
  const backups = path.join(dir, "backups");
  const v11 = openDatabase(sqlite, file, backups, { targetVersion: 11 });
  seed(v11.db);
  v11.db.close();
  return { dir, file, backups };
}

function seedV11(db: Db) {
  const job = db.prepare("INSERT INTO jobs(id,kind,mode,prompt,reference_ids,state,account_pref,priority,created_at,updated_at,rev) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  job.run("j1", "video", "reference", "biển lúc bình minh", '["r1"]', "completed", "auto", 0, 1, 1, 10);
  job.run("j2", "image", "text", "một tách cà phê", "[]", "completed", "auto", 0, 2, 2, 11);
}

describe("store schema 11 → 12", () => {
  it("backs up first, adds only jobs.characters + jobs.pov_lock, and keeps every row", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(12);
    const { file, backups } = v11Store(seedV11);
    const v12 = openDatabase(sqlite, file, backups, { targetVersion: 12 });
    expect(v12.migratedFrom).toBe(11);
    expect(path.basename(v12.backupPath!)).toMatch(/^before-v12-from-v11-\d+\.sqlite$/);
    expect(readSchemaVersion(v12.db)).toBe(12);
    const cols = (v12.db.prepare("PRAGMA table_info(jobs)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("characters");
    expect(cols).toContain("pov_lock");
    v12.db.close();
    // Repo reads/writes run on the current schema (the current Repo names every column it knows, including
    // ones later migrations added) — the rows seeded at v11 migrate up with the store.
    const cur = openDatabase(sqlite, file, backups);
    const repo = new Repo(cur.db);
    // Rows written by the old build read back with no characters and no POV lock.
    expect(repo.getJob("j1")).toMatchObject({ mode: "reference", characters: null, povLock: false });
    expect(repo.getJob("j2")).toMatchObject({ mode: "text", characters: null, povLock: false });
    // A job with a character table round-trips through the store.
    const made = repo.insertJob({
      batchId: null,
      kind: "video",
      mode: "text",
      prompt: "đi tới cánh cửa",
      referenceIds: [],
      characters: [{ name: "阿哲", referenceId: "r9", appearance: null }],
      povLock: true,
      accountPref: "auto",
      state: "queued",
      priority: 0,
      clientRequestId: null,
      now: 5,
    });
    expect(repo.getJob(made.id)).toMatchObject({ characters: [{ name: "阿哲", referenceId: "r9", appearance: null }], povLock: true });
    cur.db.close();
  });

  it("a build that only knows v11 refuses the v12 store", () => {
    const { file, backups } = v11Store(seedV11);
    openDatabase(sqlite, file, backups, { targetVersion: 12 }).db.close();
    let err: unknown;
    try {
      openDatabase(sqlite, file, backups, { targetVersion: 11 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MigrationError);
    expect((err as Error).message).toBe("Dữ liệu thuộc phiên bản mới hơn (v12) so với app (v11)");
    const raw = new sqlite.DatabaseSync(file, { readOnly: true });
    expect(readSchemaVersion(raw)).toBe(12);
    raw.close();
  });
});
