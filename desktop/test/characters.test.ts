import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildMessage, characterDirectives } from "../src/main/adapter/muse/selectors";
import { sentText } from "../src/main/httpRunner";
import { createJobSchema, mcpGenerateSchema, normaliseCreate, parseOrThrow } from "../src/shared/api/schemas";
import { openApiDocument } from "../src/shared/api/openapi";
import { TOOLS } from "../src/shared/api/mcpProtocol";
import type { ReferenceFile as Ref } from "../src/shared/types";
import { job, makeHarness, seedAccounts, textJob, type Harness } from "./helpers";

// Character table + POV lock (API `characters` / `pov_lock`): named roles for the people who may appear in a
// video. Like duration_seconds this is a template-layer mechanism — a Muse turn is text + attachments, so the
// message names every character's role and binds pictured characters to their attachment position. It guarantees
// the roles are stated unambiguously; it cannot guarantee the remote session never breaks them.

const FIX = (n: string) => fs.readFileSync(path.join(__dirname, "fixtures", "media", n));

async function addRef(h: Harness, file: string): Promise<Ref> {
  const imported = await h.media.importReference(FIX(file));
  const existing = h.repo.findRefBySha(imported.sha256);
  return (
    existing ??
    h.repo.insertRef({ sha256: imported.sha256, path: imported.path, mime: imported.mime, width: imported.width, height: imported.height, bytes: imported.bytes, now: Date.now() })
  );
}

const AZHE = { name: "阿哲", reference_id: "c1" };
const XIAOKE_VOICE = { name: "小柯", appearance: "只闻其声，永不入画。" };

describe("characters — API normalisation", () => {
  it("passes the table and the flag through only when sent (R27: old requests gain no fingerprint field)", () => {
    const plain = normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x" }));
    expect("characters" in plain).toBe(false);
    expect("pov_lock" in plain).toBe(false);
    const named = normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x", characters: [AZHE, XIAOKE_VOICE], pov_lock: true }));
    expect(named.characters).toEqual([AZHE, XIAOKE_VOICE]);
    expect(named.pov_lock).toBe(true);
    const frames = normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x", first_frame_id: "f1", last_frame_id: "f2", characters: [AZHE] }));
    expect(frames.mode).toBe("frames");
    expect(frames.characters).toEqual([AZHE]);
    const mcp = parseOrThrow(mcpGenerateSchema, { kind: "video", prompt: "x", characters: [AZHE], pov_lock: false });
    expect(mcp.characters).toEqual([AZHE]);
    expect(mcp.pov_lock).toBe(false);
  });

  it("is video-only, capped, and strict about names", () => {
    expect(() => normaliseCreate(parseOrThrow(createJobSchema, { kind: "image", prompt: "x", characters: [AZHE] })) ).toThrow(/characters/);
    expect(() => normaliseCreate(parseOrThrow(createJobSchema, { kind: "image", prompt: "x", pov_lock: true }))).toThrow(/pov_lock/);
    expect(() => parseOrThrow(createJobSchema, { kind: "video", prompt: "x", characters: [AZHE, AZHE, AZHE, AZHE, AZHE] })).toThrow();
    expect(() => parseOrThrow(createJobSchema, { kind: "video", prompt: "x", characters: [{ reference_id: "c1" }] })).toThrow();
    expect(() => normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x", characters: [{ name: "  ", reference_id: "c1" }] }))).toThrow(/name/);
    expect(() => parseOrThrow(createJobSchema, { kind: "video", prompt: "x", characters: [{ name: "阿哲", reference_id: "c1", extra: 1 }] })).toThrow();
  });

  it("refuses shared pictures, pictures reused as frame/reference, and rule-less picture-less characters", () => {
    expect(() => normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x", characters: [AZHE, { name: "小柯", reference_id: "c1" }] })) ).toThrow(/reference_id/);
    expect(() => normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x", first_frame_id: "c1", last_frame_id: "f2", characters: [AZHE] }))).toThrow(/reference_id/);
    expect(() => normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x", reference_id: "c1", characters: [AZHE] }))).toThrow(/reference_id/);
    expect(() => normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x", characters: [{ name: "小柯" }] }))).toThrow(/appearance/);
  });

  it("agents can discover the fields (OpenAPI CreateJob + the MCP tool schema)", () => {
    const doc = openApiDocument("test") as { components: { schemas: { CreateJob: { properties: Record<string, unknown> } } } };
    expect(doc.components.schemas.CreateJob.properties).toHaveProperty("characters");
    expect(doc.components.schemas.CreateJob.properties).toHaveProperty("pov_lock");
    const gen = TOOLS.find((t) => t.name === "muse_generate")!;
    expect((gen.inputSchema as { properties: Record<string, unknown> }).properties).toHaveProperty("characters");
    expect((gen.inputSchema as { properties: Record<string, unknown> }).properties).toHaveProperty("pov_lock");
  });
});

describe("characters — message template", () => {
  it("resolves attachment positions: pictured characters take the last slots, in array order", () => {
    const chars = [
      { name: "阿哲", referenceId: "c1", appearance: null },
      { name: "小柯", referenceId: null, appearance: "只闻其声，永不入画。" },
      { name: "邻居", referenceId: "c2", appearance: "只出现背影剪影" },
    ];
    expect(characterDirectives(chars, 4)).toEqual([
      { name: "阿哲", appearance: null, attachment: 3 },
      { name: "小柯", appearance: "只闻其声，永不入画。", attachment: null },
      { name: "邻居", appearance: "只出现背影剪影", attachment: 4 },
    ]);
    expect(characterDirectives(null, 4)).toEqual([]);
    expect(characterDirectives([], 4)).toEqual([]);
  });

  it("frames mode: frames keep positions 1–2 and every character is named after them", () => {
    const chars = characterDirectives(
      [
        { name: "阿哲", referenceId: "c1", appearance: null },
        { name: "小柯", referenceId: null, appearance: "只闻其声，永不入画。" },
      ],
      3,
    );
    const text = buildMessage("video", "frames", "推门", undefined, null, null, chars, false);
    expect(text).toContain("the FIRST attached image is the opening frame");
    // Round 6: the cast travels in the JSON task sheet — frames as roles 1–2, the pictured character bound
    // to attachment 3 in both `references` and `characters`, the voice-only character without an attachment.
    expect(text).toContain('"references":[{"attachment":1,"role":"first_frame"},{"attachment":2,"role":"last_frame"},{"attachment":3,"role":"character","name":"阿哲"}]');
    expect(text).toContain('"characters":[{"name":"阿哲","attachment":3,"appearance":"whenever this character appears on screen it must be this exact person — do not generate any other person in their place"},{"name":"小柯","appearance":"只闻其声，永不入画。"}]');
    expect(text).toContain("推门");
  });

  it("reference mode: the character picture follows the job's own reference", () => {
    const chars = characterDirectives([{ name: "阿哲", referenceId: "c1", appearance: "露脸时必须是这张脸" }], 2);
    const text = buildMessage("video", "reference", "走动", undefined, null, null, chars, undefined, undefined, 1);
    expect(text.startsWith("Animate the attached image into a short video, using it as the first frame: 走动")).toBe(true);
    expect(text).toContain('"references":[{"attachment":1,"role":"reference"},{"attachment":2,"role":"character","name":"阿哲"}]');
    expect(text).toContain('"characters":[{"name":"阿哲","attachment":2,"appearance":"露脸时必须是这张脸"}]');
  });

  it("pov_lock renders as a task-sheet field, independent of the character table", () => {
    expect(buildMessage("video", "text", "环顾", undefined, null, null, null, true)).toContain('"pov_lock":true');
    expect(buildMessage("video", "text", "环顾", undefined, null, null, null, false)).not.toContain('"pov_lock"');
  });

  it("without characters or pov_lock the sheet carries neither field", () => {
    const plain = buildMessage("video", "text", "x");
    expect(plain.startsWith("Generate a short video: x")).toBe(true);
    expect(plain).not.toContain('"characters"');
    expect(plain).not.toContain('"pov_lock"');
    expect(buildMessage("video", "reference", "x").startsWith("Animate the attached image into a short video, using it as the first frame: x")).toBe(true);
    const frames = buildMessage("video", "frames", "x");
    expect(frames).toContain("the FIRST attached image is the opening frame of the video and the SECOND attached image is the closing frame");
    expect(frames).toContain('"references":[{"attachment":1,"role":"first_frame"},{"attachment":2,"role":"last_frame"}]');
    // Image jobs never gain the cast/POV fields even if called with them.
    const img = buildMessage("image", "text", "x", undefined, null, null, [{ name: "阿哲", appearance: null, attachment: 1 }], true);
    expect(img.startsWith("Generate an image: x")).toBe(true);
    expect(img).not.toContain('"characters"');
    expect(img).not.toContain('"pov_lock"');
  });

  it("the channel's sent text reproduces the sheet from the stored job", () => {
    const text = sentText({
      kind: "video",
      mode: "frames",
      prompt: "推门",
      durationSeconds: null,
      aspectRatio: null,
      characters: [{ name: "阿哲", referenceId: "c1", appearance: null }],
      povLock: true,
      referenceIds: ["f1", "f2", "c1"],
    });
    expect(text).toContain('"attachment":3,"role":"character","name":"阿哲"');
    expect(text).toContain('"characters":[{"name":"阿哲","attachment":3');
    expect(text).toContain('"pov_lock":true');
  });
});

describe("characters — coordinator storage", () => {
  let h: Harness;
  let first: Ref;
  let last: Ref;
  let face: Ref;
  let clip: Ref;
  beforeEach(async () => {
    h = makeHarness();
    await seedAccounts(h, ["A"]);
    first = await addRef(h, "coffee.jpg");
    last = await addRef(h, "flowers.jpg");
    face = await addRef(h, "waves.jpg");
    clip = await addRef(h, "mountains.mp4");
  });
  afterEach(() => h?.close());

  it("stores the table and appends pictured characters after the mode's own references", () => {
    const [id] = h.coord.createJobs({
      ...textJob("đi tới cửa", { kind: "video", mode: "reference" }),
      referenceIds: [first.id],
      characters: [
        { name: "阿哲", referenceId: face.id, appearance: null },
        { name: "小柯", referenceId: null, appearance: "只闻其声，永不入画。" },
      ],
      povLock: true,
    });
    const j = job(h, id);
    expect(j.referenceIds).toEqual([first.id, face.id]);
    expect(j.characters).toEqual([
      { name: "阿哲", referenceId: face.id, appearance: null },
      { name: "小柯", referenceId: null, appearance: "只闻其声，永不入画。" },
    ]);
    expect(j.povLock).toBe(true);
    // The stored job reproduces the exact sent text: the character picture is attachment 2 in the sheet.
    expect(sentText(j)).toContain('"attachment":2,"role":"character","name":"阿哲"');
  });

  it("coexists with frames mode: the pair stays first, the character picture third", () => {
    const [id] = h.coord.createJobs({
      ...textJob("đi tới cửa", { kind: "video", mode: "frames" }),
      referenceIds: [first.id, last.id],
      characters: [{ name: "阿哲", referenceId: face.id, appearance: null }],
    });
    const j = job(h, id);
    expect(j.mode).toBe("frames");
    expect(j.referenceIds).toEqual([first.id, last.id, face.id]);
    expect(sentText(j)).toContain('"attachment":3,"role":"character","name":"阿哲"');
  });

  it("refuses a video as a character picture and one picture in two roles", () => {
    expect(() =>
      h.coord.createJobs({
        ...textJob("x", { kind: "video", mode: "reference" }),
        referenceIds: [first.id],
        characters: [{ name: "阿哲", referenceId: clip.id, appearance: null }],
      }),
    ).toThrow(/Ảnh nhân vật/);
    expect(() =>
      h.coord.createJobs({
        ...textJob("x", { kind: "video", mode: "reference" }),
        referenceIds: [first.id],
        characters: [{ name: "阿哲", referenceId: first.id, appearance: null }],
      }),
    ).toThrow(/hai vai/);
  });

  it("no table stays null and no flag stays false", () => {
    const [id] = h.coord.createJobs(textJob("x", { kind: "video", mode: "text" }));
    expect(job(h, id).characters).toBeNull();
    expect(job(h, id).povLock).toBe(false);
  });
});
