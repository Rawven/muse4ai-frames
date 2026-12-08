import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeReply } from "../src/main/adapter/fakeGateway";
import { fakeVibesMp4 } from "../src/main/adapter/vibes/fake";
import { CommandError } from "../src/main/coordinator";
import { extendSchema, mcpExtendSchema, normaliseExtend, parseOrThrow } from "../src/shared/api/schemas";
import { buildMuseExtendMessage } from "../src/shared/museExtend";
import type { ReferenceFile as Ref } from "../src/shared/types";
import { job, makeHarness, seedAccounts, settle as settleH, textJob, type Harness } from "./helpers";
import { makeApi, type ApiRig } from "./apiHelpers";

// Extend chains carry the caller's standing demands (API `characters` / `pov_lock` / `execution_path` on
// extend): the chain stores them, every step job copies them, and the step message carries the cast and the
// POV discipline in its JSON task sheet (round 6 — the same sheet a generate job sends), in words only: an
// extend send is one text with NO attachments, so a pictured character is named by words alone — the sheet
// never claims an attachment that is not sent. `execution_path` is
// a guard: a step is pinned to the path that made its source, so a demand for the other path is refused at
// creation instead of silently rerouting.

let h: Harness;
let rig: ApiRig | null = null;
afterEach(async () => {
  await rig?.close();
  rig = null;
  h?.close();
});

const SEC = 1_000;
const FIX = (n: string) => fs.readFileSync(path.join(__dirname, "fixtures", "media", n));

async function addRef(hh: Harness, file: string): Promise<Ref> {
  const imported = await hh.media.importReference(FIX(file));
  const existing = hh.repo.findRefBySha(imported.sha256);
  return (
    existing ??
    hh.repo.insertRef({ sha256: imported.sha256, path: imported.path, mime: imported.mime, width: imported.width, height: imported.height, bytes: imported.bytes, now: Date.now() })
  );
}

const PLAIN = buildMuseExtendMessage("sandbox://workspace/user/files/v.mp4", "directive", "đi tiếp về phía cửa");

describe("extend fields — step message rendering", () => {
  it("without the fields the message is the lead paragraph plus a bare task sheet (round 6: the JSON sheet replaced the prose template)", () => {
    expect(buildMuseExtendMessage("sandbox://workspace/user/files/v.mp4", "directive", "đi tiếp về phía cửa", {})).toBe(PLAIN);
    expect(buildMuseExtendMessage("sandbox://workspace/user/files/v.mp4", "directive", "đi tiếp về phía cửa", { characters: null, povLock: false })).toBe(PLAIN);
    expect(buildMuseExtendMessage("sandbox://workspace/user/files/v.mp4", "directive", "đi tiếp về phía cửa", { characters: [], povLock: null })).toBe(PLAIN);
    expect(PLAIN).toContain('"operation":"extend"');
    expect(PLAIN).toContain('"prompt":"đi tiếp về phía cửa"');
    expect(PLAIN).toContain('"tool_route":"builtin"');
    expect(PLAIN).not.toContain("characters");
    expect(PLAIN).not.toContain("pov_lock");
    expect(PLAIN).not.toContain("Point-of-view lock");
  });

  it("a pictured character is named by words only — an extend send has no attachments to point at", () => {
    const msg = buildMuseExtendMessage("sandbox://workspace/user/files/v.mp4", "directive", "đi tiếp", {
      characters: [{ name: "阿哲", referenceId: "r9", appearance: "露脸时必须是这张脸" }],
    });
    expect(msg).toContain('"name":"阿哲"');
    expect(msg).toContain('"appearance":"露脸时必须是这张脸"');
    expect(msg).not.toContain('"attachment"');
    expect(msg).not.toContain("Attached image");
  });

  it("a pictured character without a rule gets the default rule; a picture-less character keeps its own rule", () => {
    const msg = buildMuseExtendMessage("sandbox://workspace/user/files/v.mp4", "auto", null, {
      characters: [
        { name: "阿哲", referenceId: "r9", appearance: null },
        { name: "小柯", referenceId: null, appearance: "只闻其声，永不入画。" },
      ],
      povLock: true,
    });
    expect(msg).toContain('"name":"阿哲"');
    expect(msg).toContain("whenever this character appears on screen it must be this exact person");
    expect(msg).toContain('"appearance":"只闻其声，永不入画。"');
    expect(msg).toContain('"pov_lock":true');
    expect(msg).not.toContain("Next scene instruction");
  });

  it("the task sheet carries cast, POV and the directive as one JSON payload after the lead paragraph", () => {
    const msg = buildMuseExtendMessage("sandbox://workspace/user/files/v.mp4", "directive", "mở cửa", {
      characters: [{ name: "小柯", referenceId: null, appearance: "只闻其声，永不入画。" }],
      povLock: true,
    });
    expect(msg.indexOf("Extend the exact video")).toBe(0);
    expect(msg.indexOf("```muse4ai-task")).toBeGreaterThan(0);
    const sheet = JSON.parse(/```muse4ai-task\n([\s\S]*?)\n```/.exec(msg)![1]);
    expect(sheet.characters).toEqual([{ name: "小柯", appearance: "只闻其声，永不入画。" }]);
    expect(sheet.pov_lock).toBe(true);
    expect(sheet.prompt).toBe("mở cửa");
  });
});

describe("extend fields — API normalisation", () => {
  const norm = (body: unknown) => normaliseExtend("a1", parseOrThrow(extendSchema, body), 6);

  it("passes the fields through only when sent (R27: old requests gain no fingerprint field)", () => {
    const plain = norm({ mode: "directive", directive: "đi tiếp" });
    expect("characters" in plain).toBe(false);
    expect("pov_lock" in plain).toBe(false);
    expect("execution_path" in plain).toBe(false);
    const named = norm({ characters: [{ name: "阿哲", reference_id: "c1" }, { name: "小柯", appearance: "只闻其声，永不入画。" }], pov_lock: true, execution_path: "http" });
    expect(named.characters).toEqual([{ name: "阿哲", reference_id: "c1" }, { name: "小柯", appearance: "只闻其声，永不入画。" }]);
    expect(named.pov_lock).toBe(true);
    expect(named.execution_path).toBe("http");
    // The MCP schema accepts the same fields (one shape for both surfaces).
    const viaMcp = parseOrThrow(mcpExtendSchema, { asset_id: "a1", characters: [{ name: "小柯", appearance: "只闻其声，永不入画。" }], pov_lock: true, execution_path: "ui" });
    expect(viaMcp.characters).toHaveLength(1);
    expect(viaMcp.execution_path).toBe("ui");
  });

  it("obeys the create-side character rules", () => {
    expect(() => norm({ characters: [{ name: "小柯" }] })).toThrowError(/appearance/);
    expect(() => norm({ characters: [{ name: "阿哲", reference_id: "c1" }, { name: "小柯", reference_id: "c1" }] })).toThrowError(/chung một `reference_id`/);
    expect(() => norm({ characters: [{ name: "  ", appearance: "x" }] })).toThrowError(/`name`/);
  });
});

/** Fake Muse on the channel: a video prompt gets a 10 s MP4; an extend step gets (turn+1)×10 s. */
function museReply(prompt: string, _items: unknown, turn: number): FakeReply {
  if (prompt.startsWith("Extend the exact video")) {
    return { text: "Here is the cumulative video", files: [{ name: "extended.mp4", mime: "video/mp4", bytes: fakeVibesMp4((turn + 1) * 10 * SEC, turn) }] };
  }
  if (prompt.startsWith("Generate a short video")) return { text: "Here is your video", files: [{ name: "video.mp4", mime: "video/mp4", bytes: fakeVibesMp4(10 * SEC, 0) }] };
  return { text: `Trả lời: ${prompt.slice(0, 80)}` };
}

async function until(cond: () => boolean, ms = 6_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timeout waiting for condition");
    h.coord.runScheduler();
    await new Promise((r) => setTimeout(r, 10));
  }
}
const settled = (id: string) => ["completed", "failed", "needs_review", "cancelled"].includes(job(h, id).state);
const chainDone = (id: string) => ["completed", "stopped", "cancelled", "needs_review"].includes(h.repo.getChain(id)!.status);

async function httpVideo() {
  h = makeHarness({ gw: () => ({ reply: museReply }) });
  const [a] = await seedAccounts(h, ["Mây"]);
  h.coord.testSetVerified({ "muse.video.extend": true });
  const [id] = h.coord.createJobs(textJob("Một chiếc thuyền giấy trôi trên suối", { kind: "video" }));
  await until(() => settled(id));
  expect(job(h, id)).toMatchObject({ state: "completed", execPath: "http" });
  const [asset] = h.repo.assetsForJob(id);
  return { a, id, asset };
}

describe("extend fields — chain storage, step inheritance, guard", () => {
  it("the chain stores the demands, the step job copies them, and the sent step text carries cast + POV in its task sheet", async () => {
    const { a, asset } = await httpVideo();
    const face = await addRef(h, "coffee.jpg");
    const { chain } = h.coord.startExtend({
      assetId: asset.id,
      mode: "directive",
      directive: "đi tiếp về phía cửa",
      characters: [
        { name: "阿哲", referenceId: face.id, appearance: "露脸时必须是这张脸" },
        { name: "小柯", referenceId: null, appearance: "只闻其声，永不入画。" },
      ],
      povLock: true,
      execPref: "http",
      plan: { type: "steps", value: 1 },
      clientRequestId: "xf-1",
    });
    expect(h.repo.getChain(chain.id)).toMatchObject({ povLock: true, execPref: "http" });
    expect(h.repo.getChain(chain.id)!.characters).toEqual([
      { name: "阿哲", referenceId: face.id, appearance: "露脸时必须是这张脸" },
      { name: "小柯", referenceId: null, appearance: "只闻其声，永不入画。" },
    ]);
    const [step] = h.repo.jobsForChain(chain.id);
    expect(step).toMatchObject({ povLock: true, execPref: "http" });
    expect(step.characters).toHaveLength(2);
    await until(() => chainDone(chain.id));
    expect(h.repo.getChain(chain.id)!.status).toBe("completed");
    const sent = h.gwCfg(a).sent!;
    expect(sent).toHaveLength(2);
    const stepText = sent[1].prompt;
    // Round 6: cast + POV ride in the step's JSON task sheet (words only — no `attachment` field, since an
    // extend send attaches nothing), and the directive is the sheet's prompt.
    expect(stepText).toContain('"name":"阿哲"');
    expect(stepText).toContain('"appearance":"露脸时必须是这张脸"');
    expect(stepText).toContain('"name":"小柯"');
    expect(stepText).toContain('"appearance":"只闻其声，永不入画。"');
    expect(stepText).toContain('"pov_lock":true');
    expect(stepText).toContain('"prompt":"đi tiếp về phía cửa"');
    expect(stepText).not.toContain('"attachment"');
    expect(stepText).not.toContain("Attached image");
  });

  it("a chain without the fields sends the plain template, byte for byte", async () => {
    const { a, asset } = await httpVideo();
    const { chain } = h.coord.startExtend({ assetId: asset.id, mode: "directive", directive: "đi tiếp về phía cửa", plan: { type: "steps", value: 1 }, clientRequestId: "xf-2" });
    expect(h.repo.getChain(chain.id)).toMatchObject({ characters: null, povLock: false, execPref: null });
    await until(() => chainDone(chain.id));
    const source = h.repo.getRemoteSource(h.repo.assetRemoteSourceId(asset.id)!)!.museSource!.output;
    expect(h.gwCfg(a).sent![1].prompt).toBe(buildMuseExtendMessage(source, "directive", "đi tiếp về phía cửa"));
  });

  it("execution_path is a guard: demanding the other path than the source's is refused at creation", async () => {
    const { asset } = await httpVideo();
    let err: unknown;
    try {
      h.coord.startExtend({ assetId: asset.id, mode: "auto", execPref: "ui", plan: { type: "steps", value: 1 }, clientRequestId: "xf-3" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(CommandError);
    expect((err as CommandError).code).toBe("capability");
    expect((err as Error).message).toContain("http");
    expect(h.repo.chainByClientRequest("xf-3")).toBeNull();
  });

  it("a character picture that is a video, or one picture in two roles, is refused like on create", async () => {
    const { asset } = await httpVideo();
    const clip = await addRef(h, "mountains.mp4");
    expect(() =>
      h.coord.startExtend({ assetId: asset.id, mode: "auto", characters: [{ name: "阿哲", referenceId: clip.id, appearance: null }], plan: { type: "steps", value: 1 }, clientRequestId: "xf-4" }),
    ).toThrowError(/không phải video/);
    const face = await addRef(h, "coffee.jpg");
    expect(() =>
      h.coord.startExtend({
        assetId: asset.id,
        mode: "auto",
        characters: [
          { name: "阿哲", referenceId: face.id, appearance: null },
          { name: "小柯", referenceId: face.id, appearance: null },
        ],
        plan: { type: "steps", value: 1 },
        clientRequestId: "xf-5",
      }),
    ).toThrowError(/hai vai/);
  });
});

describe("extend fields — REST surface", () => {
  async function stepClock(n: number) {
    for (let i = 0; i < n; i++) {
      h.clock.t += 6_000;
      await settleH(h, 6);
    }
  }

  async function apiVideo(): Promise<{ asset_id: string }> {
    h = makeHarness({ cfg: () => ({ museExtend: {} }) });
    await seedAccounts(h, ["Mây"]);
    h.coord.testSetVerified({ "muse.video.extend": true });
    rig = await makeApi(h);
    const r = await rig.req("POST", "/v1/jobs", { token: rig.gen, json: { kind: "video", prompt: "thuyền giấy trôi trên suối" } });
    expect(r.status).toBe(202);
    await stepClock(1);
    const j = await rig.req("GET", `/v1/jobs/${r.json.jobs[0].id}`, { token: rig.gen });
    expect(j.json.status).toBe("succeeded");
    return j.json.outputs[0] as { asset_id: string };
  }

  it("POST extend with the fields stores them on the chain and the chain view reports execution_path", async () => {
    const v = await apiVideo();
    const face = await addRef(h, "coffee.jpg");
    const r = await rig!.req("POST", `/v1/assets/${v.asset_id}/extend`, {
      token: rig!.gen,
      json: {
        mode: "directive",
        directive: "đi tiếp về phía cửa",
        characters: [
          { name: "阿哲", reference_id: face.id, appearance: "露脸时必须是这张脸" },
          { name: "小柯", appearance: "只闻其声，永不入画。" },
        ],
        pov_lock: true,
        execution_path: "ui",
      },
      headers: { "idempotency-key": "xf-api-2" },
    });
    expect(r.status).toBe(202);
    expect(r.json.chain.execution_path).toBe("ui");
    const chainRow = h.repo.getChain(r.json.chain.id as string)!;
    expect(chainRow).toMatchObject({ povLock: true, execPref: "ui" });
    expect(chainRow.characters).toHaveLength(2);
    const [step] = h.repo.jobsForChain(chainRow.id);
    expect(step).toMatchObject({ povLock: true, execPref: "ui" });
    expect(step.characters).toHaveLength(2);
  });

  it("POST extend demanding the other path than the source's is a 422, and an unknown character picture is a 400", async () => {
    const v = await apiVideo();
    const wrong = await rig!.req("POST", `/v1/assets/${v.asset_id}/extend`, { token: rig!.gen, json: { execution_path: "http" }, headers: { "idempotency-key": "xf-api-4" } });
    expect(wrong.status).toBe(422);
    expect(wrong.json.code).toBe("capability_unavailable");
    const missing = await rig!.req("POST", `/v1/assets/${v.asset_id}/extend`, { token: rig!.gen, json: { characters: [{ name: "阿哲", reference_id: "nope" }] }, headers: { "idempotency-key": "xf-api-5" } });
    expect(missing.status).toBe(400);
  });
});
