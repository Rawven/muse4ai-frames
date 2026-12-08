import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MigrationError, openDatabase, readSchemaVersion, SCHEMA_VERSION } from "../src/main/db";
import { Repo } from "../src/main/repo";
import { sqlite } from "./helpers";

// Store v12 → v13: three additive columns on extend_chains (characters, pov_lock, exec_pref) so a chain carries
// the caller's standing cast/POV/path demands (API `characters` / `pov_lock` / `execution_path` on extend).
// NULL/0 = never set; chains written by the old build read back with no characters, no POV lock, no path demand.

type Db = import("node:sqlite").DatabaseSync;

function v12Store(seed: (db: Db) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-v12-"));
  const file = path.join(dir, "data", "muse.sqlite");
  const backups = path.join(dir, "backups");
  const v12 = openDatabase(sqlite, file, backups, { targetVersion: 12 });
  seed(v12.db);
  v12.db.close();
  return { dir, file, backups };
}

function seedV12(db: Db) {
  const chain = db.prepare("INSERT INTO extend_chains(id,account_id,root_asset_id,mode,directive,plan,max_steps,steps_done,status,priority,created_at,updated_at,rev) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)");
  chain.run("c1", null, "a1", "directive", "đi tiếp về phía cửa", '{"type":"steps","value":2}', 6, 0, "running", 0, 1, 1, 10);
}

describe("store schema 12 → 13", () => {
  it("backs up first, adds only the three extend_chains columns, and keeps every row", () => {
    expect(SCHEMA_VERSION).toBe(15);
    const { file, backups } = v12Store(seedV12);
    const v13 = openDatabase(sqlite, file, backups, { targetVersion: 13 });
    expect(v13.migratedFrom).toBe(12);
    expect(path.basename(v13.backupPath!)).toMatch(/^before-v13-from-v12-\d+\.sqlite$/);
    expect(readSchemaVersion(v13.db)).toBe(13);
    const cols = (v13.db.prepare("PRAGMA table_info(extend_chains)").all() as { name: string }[]).map((c) => c.name);
    expect(cols).toContain("characters");
    expect(cols).toContain("pov_lock");
    expect(cols).toContain("exec_pref");
    const repo = new Repo(v13.db);
    // A chain written by the old build reads back with no standing demands.
    expect(repo.getChain("c1")).toMatchObject({ mode: "directive", characters: null, povLock: false, execPref: null });
    v13.db.close();
    // A chain with the demands round-trips through the store (on the current schema — the current Repo
    // writes every column it knows, including ones later migrations added).
    const cur = openDatabase(sqlite, file, backups);
    const repoNow = new Repo(cur.db);
    const made = repoNow.insertChain({
      accountId: "acc1",
      rootAssetId: "a1",
      mode: "directive",
      directive: "đi tiếp",
      characters: [{ name: "阿哲", referenceId: "r9", appearance: null }],
      povLock: true,
      execPref: "http",
      plan: { type: "steps", value: 1 },
      maxSteps: 6,
      priority: 0,
      apiKeyId: null,
      clientRequestId: null,
      apiFingerprint: null,
      now: 5,
    });
    expect(repoNow.getChain(made.id)).toMatchObject({ characters: [{ name: "阿哲", referenceId: "r9", appearance: null }], povLock: true, execPref: "http" });
    cur.db.close();
  });

  it("a build that only knows v12 refuses the v13 store", () => {
    const { file, backups } = v12Store(seedV12);
    openDatabase(sqlite, file, backups, { targetVersion: 13 }).db.close();
    let err: unknown;
    try {
      openDatabase(sqlite, file, backups, { targetVersion: 12 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MigrationError);
    expect((err as Error).message).toBe("Dữ liệu thuộc phiên bản mới hơn (v13) so với app (v12)");
    const raw = new sqlite.DatabaseSync(file, { readOnly: true });
    expect(readSchemaVersion(raw)).toBe(13);
    raw.close();
  });
});
