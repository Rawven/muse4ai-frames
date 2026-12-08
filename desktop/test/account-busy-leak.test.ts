import { afterEach, describe, expect, it } from "vitest";
import { job, makeHarness, seedAccounts, type Harness } from "./helpers";

let h: Harness;
afterEach(() => h?.close());

const chat = (prompt: string) => ({ prompt, referenceIds: [] as string[], accountPref: "auto", clientRequestId: `req-${Math.random()}` });

async function until(cond: () => boolean, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timeout waiting for condition");
    h.coord.runScheduler();
    await new Promise((r) => setTimeout(r, 10));
  }
}
const settled = (id: string) => ["completed", "failed", "needs_review", "cancelled"].includes(job(h, id).state);

describe("account busy-state leak (scheduler watchdog)", () => {
  it("a stored busy account with no live run and no job is healed by one scheduler pass", async () => {
    h = makeHarness({ gw: () => ({}) });
    const [a] = await seedAccounts(h, ["Cloud"]);
    // The leak: the store says busy, but no run is registered (a run whose finally never reset the state).
    // Nothing else in the runtime clears it: recover() runs only at start-up, and no job exists to run.
    h.repo.updateAccount(a, { state: "busy" });
    h.coord.runScheduler();
    expect(h.repo.getAccount(a)!.state).toBe("ready");
  }, 30_000);

  it("after the heal, queued work runs and the account ends ready", async () => {
    h = makeHarness({ gw: () => ({}) });
    const [a] = await seedAccounts(h, ["Cloud"]);
    h.repo.updateAccount(a, { state: "busy" });
    const id = h.coord.createChatJob(chat("Tóm tắt 3 ý chính về cà phê"));
    await until(() => settled(id));
    expect(job(h, id).state).toBe("completed");
    expect(h.repo.getAccount(a)!.state).toBe("ready");
  }, 30_000);

  it("a busy account with a live run is NOT healed", async () => {
    h = makeHarness({ gw: () => ({ completeMs: 3_000 }) });
    const [a] = await seedAccounts(h, ["Cloud"]);
    const id = h.coord.createChatJob(chat("Viết một đoạn văn dài"));
    await until(() => h.repo.getAccount(a)!.state === "busy" && !settled(id));
    for (let i = 0; i < 5; i++) h.coord.runScheduler();
    expect(h.repo.getAccount(a)!.state).toBe("busy");
    expect(settled(id)).toBe(false);
    await until(() => settled(id), 15_000);
    expect(job(h, id).state).toBe("completed");
    expect(h.repo.getAccount(a)!.state).toBe("ready");
  }, 30_000);
});
