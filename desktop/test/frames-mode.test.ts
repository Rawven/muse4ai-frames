import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildMessage } from "../src/main/adapter/muse/selectors";
import { createJobSchema, mcpGenerateSchema, normaliseCreate, parseOrThrow } from "../src/shared/api/schemas";
import { openApiDocument } from "../src/shared/api/openapi";
import { TOOLS } from "../src/shared/api/mcpProtocol";
import { capKey } from "../src/shared/scheduler";
import { jobNeeds } from "../src/shared/pathCapability";
import type { ReferenceFile as Ref } from "../src/shared/types";
import { job, makeHarness, seedAccounts, type Harness } from "./helpers";

// First/last-frame transition: first_frame_id + last_frame_id travel as separate role fields (REST + MCP),
// become mode "frames" with the pair stored in role order, and the message sent to Muse names each frame's
// role instead of the reference-group wording that made Muse drop the closing frame.

const FIX = (n: string) => fs.readFileSync(path.join(__dirname, "fixtures", "media", n));

async function addRef(h: Harness, file: string): Promise<Ref> {
  const imported = await h.media.importReference(FIX(file));
  const existing = h.repo.findRefBySha(imported.sha256);
  return (
    existing ??
    h.repo.insertRef({ sha256: imported.sha256, path: imported.path, mime: imported.mime, width: imported.width, height: imported.height, bytes: imported.bytes, now: Date.now() })
  );
}

describe("frames mode — API normalisation", () => {
  it("turns the frame pair into mode frames with reference_ids in role order", () => {
    const n = normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "đi tới cửa", first_frame_id: "f1", last_frame_id: "f2", duration_seconds: 6 }));
    expect(n.mode).toBe("frames");
    expect(n.reference_ids).toEqual(["f1", "f2"]);
    expect(n.first_frame_id).toBe("f1");
    expect(n.last_frame_id).toBe("f2");
    expect(n.duration_seconds).toBe(6);
  });

  it("refuses half a pair, a pair mixed with references, frames for an image, and an explicit frames mode without the pair", () => {
    expect(() => normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x", first_frame_id: "f1" })) ).toThrow(/last_frame_id/);
    expect(() => normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x", first_frame_id: "f1", last_frame_id: "f2", reference_ids: ["r1"] }))).toThrow(/first_frame_id/);
    expect(() => normaliseCreate(parseOrThrow(createJobSchema, { kind: "image", prompt: "x", first_frame_id: "f1", last_frame_id: "f2" }))).toThrow(/chỉ dùng cho video/);
    expect(() => normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x", mode: "frames", reference_ids: ["f1", "f2"] }))).toThrow(/first_frame_id/);
  });

  it("duration_seconds is video-only and bounded; old requests gain no new fingerprint fields", () => {
    expect(() => normaliseCreate(parseOrThrow(createJobSchema, { kind: "image", prompt: "x", duration_seconds: 6 }))).toThrow(/duration_seconds/);
    expect(() => parseOrThrow(createJobSchema, { kind: "video", prompt: "x", duration_seconds: 90 })).toThrow();
    const plain = normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x", reference_id: "r1" }));
    expect("duration_seconds" in plain).toBe(false);
    expect("first_frame_id" in plain).toBe(false);
    expect(plain.mode).toBe("reference");
  });

  it("the MCP schema accepts the same fields", () => {
    const a = parseOrThrow(mcpGenerateSchema, { kind: "video", prompt: "x", first_frame_id: "f1", last_frame_id: "f2", duration_seconds: 6 });
    expect(a.first_frame_id).toBe("f1");
    expect(a.last_frame_id).toBe("f2");
    expect(a.duration_seconds).toBe(6);
  });

  it("agents can discover the new fields (OpenAPI CreateJob + the MCP tool schema)", () => {
    const doc = openApiDocument("test") as { components: { schemas: { CreateJob: { properties: Record<string, unknown> } } } };
    expect(doc.components.schemas.CreateJob.properties).toHaveProperty("first_frame_id");
    expect(doc.components.schemas.CreateJob.properties).toHaveProperty("last_frame_id");
    expect(doc.components.schemas.CreateJob.properties).toHaveProperty("duration_seconds");
    const gen = TOOLS.find((t) => t.name === "muse_generate")!;
    const props = (gen.inputSchema as { properties: Record<string, unknown> }).properties;
    expect(props).toHaveProperty("first_frame_id");
    expect(props).toHaveProperty("last_frame_id");
    expect(props).toHaveProperty("duration_seconds");
  });
});

describe("frames mode — message template", () => {
  it("names both frames' roles and demands the start/end-frame transition", () => {
    const m = buildMessage("video", "frames", "walk to the door");
    expect(m).toContain("FIRST attached image is the opening frame");
    expect(m).toContain("SECOND attached image is the closing frame");
    expect(m).toContain("start-frame and end-frame inputs");
    expect(m).toContain("do not treat them as ordinary reference images");
    expect(m).toContain("walk to the door");
    expect(m).not.toContain("seconds long");
  });

  it("states the requested duration in the task sheet when one was set (round 6: parameters travel as JSON)", () => {
    expect(buildMessage("video", "frames", "x", undefined, 6)).toContain('"duration_seconds":6');
    expect(buildMessage("video", "text", "x", undefined, 6)).toContain('"duration_seconds":6');
    expect(buildMessage("video", "frames", "x", undefined, 6)).not.toContain("seconds long");
  });

  it("every template leads with its summary line and carries the JSON task sheet (round 6)", () => {
    for (const [kind, mode, lead] of [
      ["image", "text", "Generate an image: x"],
      ["image", "reference", "Edit the attached image: x"],
      ["video", "text", "Generate a short video: x"],
      ["video", "reference", "Animate the attached image into a short video, using it as the first frame: x"],
    ] as const) {
      const m = buildMessage(kind, mode, "x");
      expect(m.startsWith(lead)).toBe(true);
      expect(m).toContain("```muse4ai-task");
      expect(m).toContain('"schema":"muse4ai.task/1"');
      expect(m).toContain('"tool_route":"builtin"');
      expect(m).toContain("muse4ai.job_result/1");
    }
    const edit = buildMessage("video", "reference", "x", "video");
    expect(edit.startsWith("Edit the attached video according to this request and return the edited MP4 video, not a still image. Use the uploaded video as the source, not a newly imagined scene: x")).toBe(true);
    expect(edit).toContain('"role":"source_video"');
  });

  it("rides on the verified video.reference capability and path needs", () => {
    expect(capKey("video", "frames")).toBe("video.reference");
    expect(jobNeeds({ kind: "video", mode: "frames", attachments: [] }).map((n) => n.cap)).toEqual(["video.reference"]);
  });
});

describe("frames mode — coordinator storage", () => {
  let h: Harness;
  let first: Ref;
  let last: Ref;
  let clip: Ref;

  beforeEach(async () => {
    h = makeHarness();
    await seedAccounts(h, ["A"]);
    first = await addRef(h, "coffee.jpg");
    last = await addRef(h, "flowers.jpg");
    clip = await addRef(h, "mountains.mp4");
  });

  afterEach(() => h.close());

  const input = (referenceIds: string[], extra: Record<string, unknown> = {}) => ({
    kind: "video" as const,
    mode: "frames" as const,
    prompt: "Đi tới cánh cửa, cuối cùng dừng trước cửa",
    referenceIds,
    accountPref: "auto",
    repeat: 1,
    clientRequestId: `frames-${Math.random()}`,
    ...extra,
  });

  it("stores the pair in role order with the requested duration", () => {
    const [id] = h.coord.createJobs(input([first.id, last.id], { durationSeconds: 6 }));
    const j = job(h, id);
    expect(j.mode).toBe("frames");
    expect(j.referenceIds).toEqual([first.id, last.id]);
    expect(j.durationSeconds).toBe(6);
  });

  it("refuses one frame, the same frame twice, and a video as a frame", () => {
    expect(() => h.coord.createJobs(input([first.id]))).toThrow(/khung đầu\/cuối/);
    expect(() => h.coord.createJobs(input([first.id, first.id]))).toThrow(/khung đầu\/cuối/);
    expect(() => h.coord.createJobs(input([first.id, clip.id]))).toThrow(/phải là ảnh/);
  });
});
