import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MediaStore, REENCODE_QUALITIES, type ImageReencoder } from "../src/main/media";
import { HTTP_ATTACH_PROVEN_BYTES, jobNeeds, pathSupports } from "../src/shared/pathCapability";
import { fakeProbe } from "./helpers";

// Oversized reference stills used to be stored as-is, so the scheduler forced every job using one onto the UI
// path (HTTP inline cap, pathCapability) — and froze when UI video dispatch paused. importReference now shrinks
// such a still at the door (same dimensions, JPEG, at/under the inline size) when a re-encoder is wired.

const FIX = (n: string) => fs.readFileSync(path.join(__dirname, "fixtures", "media", n));
const LIMIT = HTTP_ATTACH_PROVEN_BYTES.image;

/** A real JPEG header (so sniff + size parse work) padded past the inline size, like a 2.85 MiB PNG frame. */
function oversizedJpeg(): Uint8Array {
  const base = FIX("flowers.jpg");
  const pad = new Uint8Array(LIMIT + 800_000);
  const out = new Uint8Array(base.length + pad.length);
  out.set(base, 0);
  out.set(pad, base.length);
  return out;
}

function makeStore(reencodeImage?: ImageReencoder): { media: MediaStore; refsDir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-recompress-"));
  const refsDir = path.join(dir, "refs");
  const media = new MediaStore({ libraryDir: () => dir, thumbsDir: path.join(dir, "thumbs"), refsDir, probe: fakeProbe, reencodeImage });
  return { media, refsDir };
}

const smallJpeg: ImageReencoder = () => Promise.resolve(new Uint8Array(FIX("flowers.jpg")));

describe("reference import — oversized still re-encode", () => {
  it("shrinks an oversized still to at/under the inline size, so a frames job using it fits the HTTP path", async () => {
    const { media, refsDir } = makeStore(smallJpeg);
    const imported = await media.importReference(oversizedJpeg());
    expect(imported.reencoded).toBe(true);
    expect(imported.mime).toBe("image/jpeg");
    expect(imported.bytes).toBeLessThanOrEqual(LIMIT);
    expect(fs.statSync(path.join(refsDir, path.basename(imported.path))).size).toBe(imported.bytes);
    const needs = jobNeeds({ kind: "video", mode: "frames", attachments: [{ kind: "image", bytes: imported.bytes }, { kind: "image", bytes: imported.bytes }] });
    expect(pathSupports("http", needs)).toBe(true);
  });

  it("keeps the original bytes when no re-encoder is wired (previous behaviour)", async () => {
    const { media } = makeStore();
    const big = oversizedJpeg();
    const imported = await media.importReference(big);
    expect(imported.reencoded).toBe(false);
    expect(imported.bytes).toBe(big.length);
    const needs = jobNeeds({ kind: "video", mode: "frames", attachments: [{ kind: "image", bytes: imported.bytes }] });
    expect(pathSupports("http", needs)).toBe(false);
  });

  it("keeps the original bytes when the re-encoder cannot decode them", async () => {
    const { media } = makeStore(() => Promise.resolve(null));
    const big = oversizedJpeg();
    const imported = await media.importReference(big);
    expect(imported.reencoded).toBe(false);
    expect(imported.bytes).toBe(big.length);
  });

  it("does not adopt a re-encode that stays over the inline size — the original stays lossless for the UI path", async () => {
    const stillBig: ImageReencoder = () => Promise.resolve(oversizedJpeg());
    const { media } = makeStore(stillBig);
    const big = oversizedJpeg();
    const imported = await media.importReference(big);
    expect(imported.reencoded).toBe(false);
    expect(imported.bytes).toBe(big.length);
  });

  it("walks the quality ladder from the original bytes until one lands under the size", async () => {
    const calls: number[] = [];
    const ladder: ImageReencoder = (_bytes, q) => {
      calls.push(q);
      return Promise.resolve(q > 85 ? oversizedJpeg() : new Uint8Array(FIX("flowers.jpg")));
    };
    const { media } = makeStore(ladder);
    const imported = await media.importReference(oversizedJpeg());
    expect(imported.reencoded).toBe(true);
    expect(calls).toEqual(REENCODE_QUALITIES.slice(0, 2));
  });

  it("never calls the re-encoder for a still already within the inline size", async () => {
    let calls = 0;
    const counting: ImageReencoder = () => {
      calls++;
      return Promise.resolve(new Uint8Array(FIX("flowers.jpg")));
    };
    const { media } = makeStore(counting);
    const imported = await media.importReference(new Uint8Array(FIX("flowers.jpg")));
    expect(calls).toBe(0);
    expect(imported.reencoded).toBe(false);
  });
});
