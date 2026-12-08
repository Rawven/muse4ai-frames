import { afterEach, describe, expect, it } from "vitest";
import { buildMessage } from "../src/main/adapter/muse/selectors";
import { sentText } from "../src/main/httpRunner";
import { createJobSchema, mcpGenerateSchema, normaliseCreate, parseOrThrow } from "../src/shared/api/schemas";
import { openApiDocument } from "../src/shared/api/openapi";
import { TOOLS } from "../src/shared/api/mcpProtocol";
import { job, makeHarness, seedAccounts, textJob, type Harness } from "./helpers";

// Caller-set video aspect ratio (API `aspect_ratio`): like duration_seconds it is a template-layer request —
// neither path has a structured size input, so the wanted shape is stated in the message sent to Muse and
// stored on the job so the sent text can be reproduced exactly. Requests without it keep byte-identical
// templates and fingerprints.

describe("aspect_ratio — API normalisation", () => {
  it("passes the ratio through only when sent (R27: old requests gain no fingerprint field)", () => {
    const plain = normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x" }));
    expect("aspect_ratio" in plain).toBe(false);
    const wide = normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x", aspect_ratio: "16:9" }));
    expect(wide.aspect_ratio).toBe("16:9");
    const frames = normaliseCreate(parseOrThrow(createJobSchema, { kind: "video", prompt: "x", first_frame_id: "f1", last_frame_id: "f2", aspect_ratio: "9:16" }));
    expect(frames.aspect_ratio).toBe("9:16");
    const mcp = parseOrThrow(mcpGenerateSchema, { kind: "video", prompt: "x", aspect_ratio: "1:1" });
    expect(mcp.aspect_ratio).toBe("1:1");
  });

  it("is video-only and limited to the known shapes", () => {
    expect(() => normaliseCreate(parseOrThrow(createJobSchema, { kind: "image", prompt: "x", aspect_ratio: "16:9" }))).toThrow(/aspect_ratio/);
    expect(() => parseOrThrow(createJobSchema, { kind: "video", prompt: "x", aspect_ratio: "21:9" })).toThrow();
    expect(() => parseOrThrow(createJobSchema, { kind: "video", prompt: "x", aspect_ratio: "800x600" })).toThrow();
  });

  it("agents can discover the field (OpenAPI CreateJob + the MCP tool schema)", () => {
    const doc = openApiDocument("test") as { components: { schemas: { CreateJob: { properties: Record<string, unknown> } } } };
    expect(doc.components.schemas.CreateJob.properties).toHaveProperty("aspect_ratio");
    const gen = TOOLS.find((t) => t.name === "muse_generate")!;
    expect((gen.inputSchema as { properties: Record<string, unknown> }).properties).toHaveProperty("aspect_ratio");
  });
});

describe("aspect_ratio — message template", () => {
  it("states the wanted shape, with its orientation word, on every video template", () => {
    expect(buildMessage("video", "text", "x", undefined, null, "16:9")).toBe("Generate a short video: x The video must have an aspect ratio of 16:9 (landscape).");
    expect(buildMessage("video", "reference", "x", undefined, null, "9:16")).toContain("aspect ratio of 9:16 (portrait)");
    expect(buildMessage("video", "reference", "x", "video", null, "1:1")).toContain("aspect ratio of 1:1 (square)");
    expect(buildMessage("video", "frames", "x", undefined, 6, "9:16")).toContain("exactly 6 seconds long. The video must have an aspect ratio of 9:16 (portrait). x");
  });

  it("templates without a ratio stay byte-identical (and images never gain one)", () => {
    expect(buildMessage("video", "text", "x")).toBe("Generate a short video: x");
    expect(buildMessage("video", "text", "x", undefined, 6)).toBe("Generate a short video: x The video must be exactly 6 seconds long.");
    expect(buildMessage("video", "reference", "x")).toBe("Animate the attached image into a short video, using it as the first frame: x");
    expect(buildMessage("image", "text", "x", undefined, null, "16:9")).toBe("Generate an image: x");
  });

  it("the channel's sent text carries the ratio from the stored job (reconcile reproduces it exactly)", () => {
    const text = sentText({ kind: "video", mode: "text", prompt: "x", durationSeconds: null, aspectRatio: "3:4" });
    expect(text).toBe("Generate a short video: x The video must have an aspect ratio of 3:4 (portrait).");
  });
});

describe("aspect_ratio — coordinator storage", () => {
  let h: Harness;
  afterEach(() => h?.close());

  it("stores the requested ratio on the job; no request stays null", async () => {
    h = makeHarness();
    await seedAccounts(h, ["A"]);
    const [wide] = h.coord.createJobs({ ...textJob("x", { kind: "video", mode: "text" }), aspectRatio: "16:9" });
    expect(job(h, wide).aspectRatio).toBe("16:9");
    const [plain] = h.coord.createJobs(textJob("x", { kind: "video", mode: "text" }));
    expect(job(h, plain).aspectRatio).toBeNull();
  });
});
