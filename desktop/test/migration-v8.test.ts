import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MigrationError, openDatabase, readSchemaVersion } from "../src/main/db";
import { EmployeeStore } from "../src/main/employee/store";
import { isInside, makePaths } from "../src/main/paths";
import { Repo } from "../src/main/repo";
import { mergeVersionsRecord, rollbackCheck } from "../src/shared/updates";
import { sqlite } from "./helpers";

// Build 4.0 — store v7 → v8 (“Nhân viên Muse”): additive only, backed up first, old builds refuse the new store.

type Db = import("node:sqlite").DatabaseSync;

function v7Store(seed: (db: Db) => void) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-v7-"));
  const file = path.join(dir, "data", "muse.sqlite");
  const backups = path.join(dir, "backups");
  const v7 = openDatabase(sqlite, file, backups, { targetVersion: 7 });
  seed(v7.db);
  v7.db.close();
  return { dir, file, backups };
}

/** Every table with its columns and rows, in a stable order. */
function dump(db: Db): Record<string, { cols: string[]; rows: Record<string, unknown>[] }> {
  const out: Record<string, { cols: string[]; rows: Record<string, unknown>[] }> = {};
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((t) => t.name);
  for (const t of tables) {
    const cols = (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    out[t] = { cols, rows: db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all() as Record<string, unknown>[] };
  }
  return out;
}

function seedV7(db: Db) {
  db.prepare("INSERT INTO proxies(id,label,scheme,host,port,secret_ref,has_auth,health,created_at,rev) VALUES('p1','P01','http','10.0.0.1',8080,'vault:p1',1,'healthy',1,1)").run();
  db.prepare(`INSERT INTO accounts(id,alias,alias_key,avatar,state,proxy_id,capabilities,today_count,today_date,quota,last_active_at,fail_times,created_at,rev,exec_mode,max_concurrent,ui_max_concurrent) VALUES
    ('a1','Mây','mây',2,'ready','p1','{"muse.image":true}',4,'2026-12-03','{"weekly":1}',1700,'[1,2]',10,20,'http',7,3),
    ('a2','Gió','gió',5,'needs_login',NULL,'{}',0,'',NULL,NULL,'[]',11,21,'auto',10,2)`).run();
  const job = db.prepare("INSERT INTO jobs(id,kind,mode,prompt,state,account_id,api_key_id,result_text,conversation_id,created_at,updated_at,rev) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)");
  for (let i = 0; i < 50; i++) job.run(`j${i}`, i % 3 === 0 ? "chat" : "image", "text", `việc ${i} 🙂`, i % 5 === 0 ? "failed" : "completed", "a1", i % 2 ? "k1" : null, i % 3 === 0 ? `trả lời ${i}` : null, i % 3 === 0 ? `mc_${i}` : null, i, i, 100 + i);
  const asset = db.prepare("INSERT INTO assets(id,job_id,path,sha256,kind,mime,bytes,created_at,rev) VALUES(?,?,?,?,?,?,?,?,?)");
  for (let i = 0; i < 20; i++) asset.run(`as${i}`, `j${i}`, `x${i}.png`, `s${i}`, "image", "image/png", 10 + i, i, 200 + i);
  db.prepare("INSERT INTO api_keys(id,name,name_key,scope,token_sha256,created_at) VALUES('k1','Claude','claude','generate','h1',5),('k2','Chỉ xem','chỉ xem','read','h2',6)").run();
  db.prepare("INSERT INTO settings(key,value) VALUES('apiEnabled','true'),('language','\"vi\"')").run();
  db.prepare("INSERT INTO muse_conversations(id,account_id,conversation,kind,owner_api_key_id) VALUES('mc_0','a1','/thread/x','chat','k1')").run();
  db.prepare("INSERT INTO oauth_clients(id,name,created_at) VALUES('oc_1','ChatGPT',7)").run();
  db.prepare("INSERT INTO attempts(id,job_id,account_id,phase,started_at) VALUES('at1','j1','a1','submit',1)").run();
}

describe("store schema 7 → 8", () => {
  it("AC-MIG-01: backs up first, keeps every existing row and column, and only adds tables and one column", () => {
    const { file, backups } = v7Store(seedV7);
    const raw = new sqlite.DatabaseSync(file);
    const before = dump(raw);
    raw.close();
    expect(before.jobs.rows).toHaveLength(50);

    // Pinned to v8: this file specifies the 7 → 8 step even after later migrations land.
    const v8 = openDatabase(sqlite, file, backups, { targetVersion: 8 });
    expect(v8.migratedFrom).toBe(7);
    expect(path.basename(v8.backupPath!)).toMatch(/^before-v8-from-v7-\d+\.sqlite$/);
    expect((v8.db.prepare("PRAGMA quick_check").get() as { quick_check: string }).quick_check).toBe("ok");
    expect(readSchemaVersion(v8.db)).toBe(8);

    // The copy taken before the upgrade is the old store, complete.
    const bak = new sqlite.DatabaseSync(v8.backupPath!, { readOnly: true });
    expect(readSchemaVersion(bak)).toBe(7);
    const { meta: _m, ...bakRest } = dump(bak);
    const { meta: _m2, ...beforeRest } = before;
    expect(bakRest).toEqual(beforeRest);
    bak.close();

    const after = dump(v8.db);
    for (const [table, old] of Object.entries(before)) {
      if (table === "meta") continue;
      const now = after[table];
      expect(now, table).toBeDefined();
      if (table === "accounts") {
        expect(now.cols).toEqual([...old.cols, "media_when_staffed"]);
        expect(now.rows.map(({ media_when_staffed, ...r }) => r)).toEqual(old.rows);
        expect(now.rows.every((r) => r.media_when_staffed === 0)).toBe(true); // AC-ROT-03: off by default
      } else {
        expect(now.cols, table).toEqual(old.cols);
        expect(now.rows, table).toEqual(old.rows);
      }
    }
    const added = Object.keys(after).filter((t) => !(t in before)).sort();
    expect(added).toEqual(["employee_files", "employee_snapshots", "employee_swaps", "employee_task_events", "employee_task_turns", "employee_tasks", "employees"]);
    for (const t of added) expect(after[t].rows, t).toEqual([]);

    // The current build reads and writes the upgraded store.
    const repo = new Repo(v8.db);
    expect(repo.getAccount("a1")).toMatchObject({ alias: "Mây", proxyId: "p1", execMode: "http", mediaWhenStaffed: false });
    repo.updateAccount("a1", { mediaWhenStaffed: true });
    expect(repo.getAccount("a1")!.mediaWhenStaffed).toBe(true);
    expect(repo.getAccount("a2")!.mediaWhenStaffed).toBe(false);
    expect(repo.getJob("j3")).toMatchObject({ kind: "chat", resultText: "trả lời 3" });
    // New records take revisions above everything the old store handed out.
    const store = new EmployeeStore(repo);
    const before8 = repo.currentRev();
    expect(before8).toBeGreaterThanOrEqual(219);
    expect(store.insertEmployee({ name: "Biên kịch", handle: "bien-kich" }, 1).rev).toBe(before8 + 1);
    v8.db.close();

    const again = openDatabase(sqlite, file, backups, { targetVersion: 8 });
    expect(again.migratedFrom).toBeNull();
    expect(again.backupPath).toBeNull();
    expect(new Repo(again.db).currentRev()).toBe(before8 + 1); // employees count towards the store-wide revision
    again.db.close();
  });

  it("AC-MIG-02: a build that only knows v7 refuses the v8 store, and going back to it is not offered", () => {
    const { file, backups } = v7Store(seedV7);
    openDatabase(sqlite, file, backups, { targetVersion: 8 }).db.close();
    let err: unknown;
    try {
      openDatabase(sqlite, file, backups, { targetVersion: 7 });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(MigrationError);
    expect((err as Error).message).toBe("Dữ liệu thuộc phiên bản mới hơn (v8) so với app (v7)");
    // Nothing was touched by the refusal.
    const raw = new sqlite.DatabaseSync(file, { readOnly: true });
    expect(readSchemaVersion(raw)).toBe(8);
    raw.close();

    let record = mergeVersionsRecord(null, { version: "2.0.0-beta.35", schema: 7, storeSchema: 7 });
    expect(rollbackCheck("2.0.0-beta.35", record)).toMatchObject({ version: "2.0.0-beta.35" });
    record = mergeVersionsRecord(record, { version: "2.1.0-beta.1", schema: 8, storeSchema: 8 });
    expect(rollbackCheck("2.0.0-beta.35", record)).toEqual({ ok: false, version: "2.0.0-beta.35", reason: "newer_data" });
  });

  it("AC-MIG-03: profiles live in the app's data folder, next to the store — never in the media library", () => {
    const p = makePaths(path.join("/r", "MuseStudio"), path.join("/l", "MuseStudio"), "/pictures");
    expect(p.employees).toBe(path.join("/r", "MuseStudio", "employees"));
    expect(isInside(p.employees, [p.roaming])).toBe(true);
    expect(path.dirname(p.employees)).toBe(path.dirname(path.dirname(p.db)));
    expect(isInside(p.employees, [p.defaultLibrary, p.local, p.backups, p.logs])).toBe(false);
  });

  it("AC-EMP-03: one account belongs to one employee — refused by the store itself, not only by the screens", () => {
    const { file, backups } = v7Store(seedV7);
    const { db } = openDatabase(sqlite, file, backups, { targetVersion: 8 });
    const repo = new Repo(db);
    const store = new EmployeeStore(repo);
    const a = store.insertEmployee({ name: "Biên kịch", handle: "bien-kich", accountId: "a1" }, 1);
    expect(() => store.insertEmployee({ name: "Thiết kế", handle: "thiet-ke", accountId: "a1" }, 2)).toThrow(/UNIQUE/);
    expect(store.listEmployees().map((e) => e.name)).toEqual(["Biên kịch"]);
    const b = store.insertEmployee({ name: "Thiết kế", handle: "thiet-ke" }, 3);
    const c = store.insertEmployee({ name: "Nghiên cứu", handle: "nghien-cuu" }, 4); // any number of employees without an account
    expect([b.accountId, c.accountId]).toEqual([null, null]);
    expect(() => store.updateEmployee(b.id, { accountId: "a1" }, 5)).toThrow(/UNIQUE/);
    expect(store.getEmployee(b.id)!.accountId).toBeNull();
    // A direct statement that skips the store's code is refused as well.
    expect(() => db.prepare("UPDATE employees SET account_id='a1' WHERE id=?").run(c.id)).toThrow(/UNIQUE/);
    expect(store.employeeOfAccount("a1")!.id).toBe(a.id);
    // Once the first employee lets go, the account is free again.
    store.updateEmployee(a.id, { accountId: null }, 6);
    expect(store.updateEmployee(b.id, { accountId: "a1" }, 7)!.accountId).toBe("a1");
    expect([...store.attachedAccountIds()]).toEqual(["a1"]);
    db.close();
  });
});
