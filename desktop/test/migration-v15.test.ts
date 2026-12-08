import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MigrationError, openDatabase, readSchemaVersion, SCHEMA_VERSION } from "../src/main/db";
import { Repo } from "../src/main/repo";
import { sqlite } from "./helpers";

// Store v14 → v15 (round 7, rolling video-quota ledger): two new tables — video_quota_events (one row per
// counted consumption: job / manual / adjust) and video_quota_state (per-account budget override and the
// QUOTA_LIMIT calibration). Nothing existing is touched; an account with no rows reads as a fresh ledger.

type Db = import("node:sqlite").DatabaseSync;

function v14Store(seed: (db: Db) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-v14-"));
  const file = path.join(dir, "data", "muse.sqlite");
  const backups = path.join(dir, "backups");
  const v14 = openDatabase(sqlite, file, backups, { targetVersion: 14 });
  seed(v14.db);
  v14.db.close();
  return { dir, file, backups };
}

function seedV14(db: Db) {
  db.prepare("INSERT INTO accounts(id,alias,alias_key,avatar,state,state_until,state_note,proxy_id,capabilities,today_count,today_date,quota,last_active_at,fail_times,created_at,rev) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("a1", "Mây", "mây", 0, "ready", null, null, null, "{}", 0, "", null, null, "[]", 1, 1);
  db.prepare("INSERT INTO jobs(id,kind,mode,prompt,account_pref,state,created_at,updated_at,rev) VALUES(?,?,?,?,?,?,?,?,?)").run("j1", "video", "text", "đi tới cửa", "auto", "completed", 1, 1, 10);
}

describe("store schema 14 → 15", () => {
  it("backs up first, adds the ledger tables, and keeps every row (a fresh account reads an empty ledger)", () => {
    expect(SCHEMA_VERSION).toBe(15);
    const { file, backups } = v14Store(seedV14);
    const v15 = openDatabase(sqlite, file, backups);
    expect(v15.migratedFrom).toBe(14);
    expect(path.basename(v15.backupPath!)).toMatch(/^before-v15-from-v14-\d+\.sqlite$/);
    expect(readSchemaVersion(v15.db)).toBe(15);
    const tables = (v15.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((t) => t.name);
    expect(tables).toContain("video_quota_events");
    expect(tables).toContain("video_quota_state");
    const repo = new Repo(v15.db);
    expect(repo.getJob("j1")).toMatchObject({ state: "completed" });
    // No ledger rows yet: default budget, nothing used, no calibration.
    expect(repo.videoQuota("a1", 1_000_000)).toMatchObject({ budget: 100, used: 0, remaining: 100, exhaustedUntil: null, nextFreeAt: null });
    // The ledger round-trips: an event, a budget override and a calibration.
    const now = 1_000_000;
    repo.recordVideoQuotaEvent("a1", { at: now, delta: 1, source: "job", jobId: "j1" }, now);
    repo.setVideoQuotaBudget("a1", 40, now);
    repo.markVideoQuotaExhausted("a1", now + 60_000, now);
    expect(repo.videoQuota("a1", now)).toMatchObject({ budget: 40, used: 1, remaining: 0, exhaustedUntil: now + 60_000, nextFreeAt: now + 60_000 });
    repo.clearVideoQuotaExhausted("a1", now);
    expect(repo.videoQuota("a1", now)).toMatchObject({ remaining: 39, exhaustedUntil: null });
    v15.db.close();
  });

  it("a build that only knows v14 refuses the v15 store", () => {
    const { file, backups } = v14Store(seedV14);
    openDatabase(sqlite, file, backups).db.close();
    let err: unknown;
    try {
      openDatabase(sqlite, file, backups, { targetVersion: 14 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MigrationError);
    expect((err as Error).message).toBe("Dữ liệu thuộc phiên bản mới hơn (v15) so với app (v14)");
    const raw = new sqlite.DatabaseSync(file, { readOnly: true });
    expect(readSchemaVersion(raw)).toBe(15);
    raw.close();
  });
});
