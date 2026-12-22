// @ts-check

export const CLOUD_RECORD_MAX_BYTES = 20 * 1024 * 1024;
export const CLOUD_RECORD_CHUNK_BYTES = 256 * 1024;
export const CLOUD_RECORD_CHUNK_FORMAT = "cloud-record-chunks-v1";
export const PASSWORD_HASH_VERSION = 2;
const PASSWORD_ITERATIONS_PER_STAGE = 100_000;
const PASSWORD_HASH_STAGES = 6;

/** Shared UTF-8 encoder for hashing and Worker request envelopes. */
export const authEncoder = new TextEncoder();

/** @typedef {Record<string, unknown> & {
 *   format: string,
 *   revision: number,
 *   byteLength: number,
 *   chunkCount: number,
 *   sha256: string
 * }} ChunkedCloudRecordManifest */
/** @typedef {{get: (key: string) => Promise<unknown>}} ChunkedCloudRecordStorage */

/**
 * @param {ArrayBuffer | Uint8Array} bytes
 * @returns {string}
 */
export function toHex(bytes) {
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * @param {string} value
 * @returns {Promise<string>}
 */
export async function digestHex(value) {
  return toHex(await crypto.subtle.digest("SHA-256", authEncoder.encode(value)));
}

/**
 * @param {string} recordKey
 * @param {number} revision
 * @param {number} index
 * @returns {string}
 */
export function cloudRecordChunkKey(recordKey, revision, index) {
  return `${recordKey}:chunk:${revision}:${index}`;
}

/**
 * @param {unknown} record
 * @returns {record is ChunkedCloudRecordManifest}
 */
export function isChunkedCloudRecord(record) {
  if (!record || typeof record !== "object") return false;
  const manifest = /** @type {Record<string, unknown>} */ (record);
  return Boolean(
    manifest.format === CLOUD_RECORD_CHUNK_FORMAT &&
    typeof manifest.revision === "number" && Number.isSafeInteger(manifest.revision) && manifest.revision > 0 &&
    typeof manifest.byteLength === "number" && Number.isSafeInteger(manifest.byteLength) && manifest.byteLength > CLOUD_RECORD_CHUNK_BYTES &&
    manifest.byteLength <= CLOUD_RECORD_MAX_BYTES &&
    typeof manifest.chunkCount === "number" && Number.isSafeInteger(manifest.chunkCount) &&
    manifest.chunkCount === Math.ceil(manifest.byteLength / CLOUD_RECORD_CHUNK_BYTES) &&
    manifest.chunkCount <= Math.ceil(CLOUD_RECORD_MAX_BYTES / CLOUD_RECORD_CHUNK_BYTES) &&
    typeof manifest.sha256 === "string" && /^[a-f0-9]{64}$/.test(manifest.sha256)
  );
}

/**
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function encodeCloudRecordChunk(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += 32 * 1024) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 32 * 1024, bytes.byteLength)));
  }
  return btoa(binary);
}

/**
 * @param {unknown} value
 * @param {number} expectedByteLength
 * @returns {Uint8Array | null}
 */
export function decodeCloudRecordChunk(value, expectedByteLength) {
  if (typeof value !== "string") return null;
  let binary;
  try {
    binary = atob(value);
  } catch {
    return null;
  }
  if (binary.length !== expectedByteLength) return null;
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * @param {ChunkedCloudRecordStorage} storage
 * @param {string} recordKey
 * @param {unknown} record
 * @returns {Promise<string>}
 */
export async function readChunkedCloudRecordPayload(storage, recordKey, record) {
  if (!isChunkedCloudRecord(record)) throw new Error("Stored cloud record manifest is invalid.");
  const chunks = await Promise.all(Array.from({ length: record.chunkCount }, (_, index) =>
    storage.get(cloudRecordChunkKey(recordKey, record.revision, index))
  ));
  const bytes = new Uint8Array(record.byteLength);
  let offset = 0;
  for (let index = 0; index < chunks.length; index += 1) {
    const expectedLength = Math.min(CLOUD_RECORD_CHUNK_BYTES, record.byteLength - offset);
    const decoded = decodeCloudRecordChunk(chunks[index], expectedLength);
    if (!decoded) throw new Error("Stored cloud record chunk is missing or malformed.");
    bytes.set(decoded, offset);
    offset += decoded.byteLength;
  }
  if (offset !== record.byteLength) throw new Error("Stored cloud record length does not match its manifest.");
  const payload = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (await digestHex(payload) !== record.sha256) {
    throw new Error("Stored cloud record checksum does not match its manifest.");
  }
  return payload;
}

/**
 * Derive the account password hash with six independently salted PBKDF2 stages.
 * @param {string} password
 * @param {string} salt
 * @returns {Promise<string>}
 */
export async function derivePasswordHash(password, salt) {
  // Cloudflare Workers rejects a single PBKDF2 deriveBits call above 100,000
  // iterations. Chain six independently salted PBKDF2 stages so each native
  // operation stays within that limit while preserving 600,000 total rounds
  // of PBKDF2-HMAC-SHA256 work for every password.
  let input = authEncoder.encode(password);
  for (let stage = 0; stage < PASSWORD_HASH_STAGES; stage += 1) {
    const material = await crypto.subtle.importKey("raw", input, "PBKDF2", false, ["deriveBits"]);
    const stageSalt = authEncoder.encode(
      `${salt}:portfolio-terminal:password:v${PASSWORD_HASH_VERSION}:stage:${stage}`
    );
    input = new Uint8Array(await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt: stageSalt, iterations: PASSWORD_ITERATIONS_PER_STAGE, hash: "SHA-256" },
      material, 256
    ));
  }
  return toHex(input);
}

/**
 * @param {unknown} left
 * @param {unknown} right
 * @returns {boolean}
 */
export function secureEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string" || left.length !== right.length) return false;
  let mismatch = 0;
  for (let i = 0; i < left.length; i += 1) mismatch |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return mismatch === 0;
}

/**
 * @param {unknown} value
 * @returns {value is "en" | "ru"}
 */
export function isSupportedLanguage(value) {
  return value === "en" || value === "ru";
}

/**
 * @param {{id: string, name: string, role: string, language?: unknown, createdAt: string}} user
 * @returns {{id: string, name: string, role: string, language: "en" | "ru", createdAt: string}}
 */
export function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    role: user.role,
    language: isSupportedLanguage(user.language) ? user.language : "en",
    createdAt: user.createdAt
  };
}

/**
 * @param {string} name
 * @param {unknown} password
 * @returns {boolean}
 */
export function validAccountInput(name, password) {
  return name.length >= 2 && name.length <= 60 &&
    typeof password === "string" && password.length >= 6 && password.length <= 128;
}
