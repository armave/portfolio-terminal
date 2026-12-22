import { describe, expect, it } from "vitest";
import {
  CLOUD_RECORD_CHUNK_BYTES,
  CLOUD_RECORD_CHUNK_FORMAT,
  PASSWORD_HASH_VERSION,
  cloudRecordChunkKey,
  decodeCloudRecordChunk,
  derivePasswordHash,
  digestHex,
  encodeCloudRecordChunk,
  isChunkedCloudRecord,
  isSupportedLanguage,
  publicUser,
  readChunkedCloudRecordPayload,
  secureEqual,
  toHex,
  validAccountInput
} from "../../worker/cloudRecordChunking.js";

describe("cloud record chunking and account helpers", () => {
  it("constructs revision-scoped chunk keys and validates manifest bounds", () => {
    expect(cloudRecordChunkKey("record", 7, 2)).toBe("record:chunk:7:2");
    const manifest = {
      format: CLOUD_RECORD_CHUNK_FORMAT,
      revision: 1,
      byteLength: CLOUD_RECORD_CHUNK_BYTES + 1,
      chunkCount: 2,
      sha256: "a".repeat(64)
    };
    expect(isChunkedCloudRecord(manifest)).toBe(true);
    expect(isChunkedCloudRecord({ ...manifest, byteLength: CLOUD_RECORD_CHUNK_BYTES })).toBe(false);
    expect(isChunkedCloudRecord({ ...manifest, chunkCount: 3 })).toBe(false);
    expect(isChunkedCloudRecord({ ...manifest, sha256: "bad" })).toBe(false);
    expect(isChunkedCloudRecord(null)).toBe(false);
  });

  it("encodes and decodes exact byte lengths and rejects malformed base64", () => {
    const bytes = new TextEncoder().encode("Portfolio Navigator ✓");
    const encoded = encodeCloudRecordChunk(bytes);
    expect(decodeCloudRecordChunk(encoded, bytes.length)).toEqual(bytes);
    expect(decodeCloudRecordChunk(encoded, bytes.length + 1)).toBeNull();
    expect(decodeCloudRecordChunk("%%%", 1)).toBeNull();
    expect(decodeCloudRecordChunk(42, 1)).toBeNull();
    expect(toHex(new Uint8Array([0, 15, 255]))).toBe("000fff");
  });

  it("verifies exact chunked payload bytes before returning the decoded record", async () => {
    const payload = "a".repeat(CLOUD_RECORD_CHUNK_BYTES) + "cloud-record-tail";
    const bytes = new TextEncoder().encode(payload);
    const revision = 9;
    const chunks = [
      encodeCloudRecordChunk(bytes.subarray(0, CLOUD_RECORD_CHUNK_BYTES)),
      encodeCloudRecordChunk(bytes.subarray(CLOUD_RECORD_CHUNK_BYTES))
    ];
    const values = new Map(chunks.map((chunk, index) => [
      cloudRecordChunkKey("historyRecord", revision, index), chunk
    ]));
    const storage = { get: async (key: string) => values.get(key) };
    const manifest = {
      format: CLOUD_RECORD_CHUNK_FORMAT,
      revision,
      byteLength: bytes.byteLength,
      chunkCount: chunks.length,
      sha256: await digestHex(payload)
    };

    expect(await readChunkedCloudRecordPayload(storage, "historyRecord", manifest)).toBe(payload);
    await expect(readChunkedCloudRecordPayload(storage, "historyRecord", {}))
      .rejects.toThrow("Stored cloud record manifest is invalid.");

    values.delete(cloudRecordChunkKey("historyRecord", revision, 1));
    await expect(readChunkedCloudRecordPayload(storage, "historyRecord", manifest))
      .rejects.toThrow("Stored cloud record chunk is missing or malformed.");

    values.set(cloudRecordChunkKey("historyRecord", revision, 1), chunks[1]);
    await expect(readChunkedCloudRecordPayload(storage, "historyRecord", {
      ...manifest, sha256: "0".repeat(64)
    })).rejects.toThrow("Stored cloud record checksum does not match its manifest.");
  });

  it("retains the staged PBKDF2-SHA-256 password hash contract", async () => {
    const first = await derivePasswordHash("correct horse battery staple", "test-salt");
    const second = await derivePasswordHash("correct horse battery staple", "test-salt");
    const different = await derivePasswordHash("different password", "test-salt");
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(first).toBe(second);
    expect(first).not.toBe(different);
    expect(PASSWORD_HASH_VERSION).toBe(2);
  });

  it("compares secrets without coercion and validates account/language input", () => {
    expect(secureEqual("same", "same")).toBe(true);
    expect(secureEqual("same", "diff")).toBe(false);
    expect(secureEqual("short", "longer")).toBe(false);
    expect(secureEqual(1, "1")).toBe(false);
    expect(validAccountInput("ab", "123456")).toBe(true);
    expect(validAccountInput("a", "123456")).toBe(false);
    expect(validAccountInput("a".repeat(61), "123456")).toBe(false);
    expect(validAccountInput("account", "12345")).toBe(false);
    expect(validAccountInput("account", "p".repeat(129))).toBe(false);
    expect(isSupportedLanguage("en")).toBe(true);
    expect(isSupportedLanguage("ru")).toBe(true);
    expect(isSupportedLanguage("fr")).toBe(false);
    expect(publicUser({
      id: "id", name: "Armen", role: "admin", language: "ru", createdAt: "created"
    })).toEqual({
      id: "id", name: "Armen", role: "admin", language: "ru", createdAt: "created"
    });
    expect(publicUser({
      id: "id", name: "Guest", role: "guest", language: "fr", createdAt: "created"
    }).language).toBe("en");
  });
});
