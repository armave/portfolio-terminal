const PORTFOLIO_STATE_COMPRESSION_PREFIX = 'pt-state-lzss-v1:';
const PORTFOLIO_STATE_COMPRESSION_THRESHOLD_BYTES = 64 * 1024;
const MAX_PORTFOLIO_STATE_DECOMPRESSED_BYTES = 32 * 1024 * 1024;
const LZSS_MIN_MATCH = 3;
const LZSS_MAX_MATCH = 18;
const LZSS_WINDOW_SIZE = 4095;
const LZSS_MAX_CHAIN_CANDIDATES = 24;
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Synchronous, dependency-free LZSS storage encoding for the large compact
 * portfolio snapshot. The localStorage commit remains synchronous and atomic;
 * small/legacy snapshots remain ordinary JSON for backward compatibility.
 *
 * The prefix is versioned so a future codec can coexist with this reader.
 */
/** @param {string} json @returns {string} */
export function encodePortfolioStateSnapshotJson(json:string):string {
  if (typeof json !== 'string' || json.length < PORTFOLIO_STATE_COMPRESSION_THRESHOLD_BYTES ||
      typeof TextEncoder === 'undefined') return json;

  try {
    const input = new TextEncoder().encode(json);
    if (input.length < PORTFOLIO_STATE_COMPRESSION_THRESHOLD_BYTES ||
        input.length > MAX_PORTFOLIO_STATE_DECOMPRESSED_BYTES) return json;

    const compressed = compressLzss(input);
    const encoded = PORTFOLIO_STATE_COMPRESSION_PREFIX + encodeBase64(compressed);
    // Do not make high-entropy snapshots larger than their legacy JSON form.
    return encoded.length < json.length ? encoded : json;
  } catch {
    // Compression is an optimization, never a reason to reject a valid snapshot.
    return json;
  }
}

/**
 * Decodes both current compressed snapshots and legacy plain JSON values.
 * This function is self-contained so browser smoke tooling can inject the
 * exact decoder used by the application into its page context.
 *
 * @param {string} raw
 * @returns {string}
 */
export function decodePortfolioStateSnapshotJson(raw:string):string {
  const prefix = 'pt-state-lzss-v1:';
  const maxDecompressedBytes = 32 * 1024 * 1024;
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  if (!raw.startsWith(prefix)) return raw;
  if (typeof TextDecoder === 'undefined') throw new Error('Portfolio snapshot decoding is unavailable.');

  const value = raw.slice(prefix.length);
  const decodeBase64 = (encoded:string):Uint8Array => {
    if (!encoded || encoded.length % 4 !== 0) throw new Error('Compressed portfolio snapshot has invalid base64.');
    const lookup = new Int16Array(128);
    lookup.fill(-1);
    for (let index = 0; index < alphabet.length; index += 1) {
      lookup[alphabet.charCodeAt(index)] = index;
    }

    const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
    const output = new Uint8Array((encoded.length / 4) * 3 - padding);
    let target = 0;
    for (let index = 0; index < encoded.length; index += 4) {
      const ca = encoded.charCodeAt(index);
      const cb = encoded.charCodeAt(index + 1);
      const cc = encoded.charCodeAt(index + 2);
      const cd = encoded.charCodeAt(index + 3);
      const a = ca < 128 ? lookup[ca] : -1;
      const b = cb < 128 ? lookup[cb] : -1;
      const c = cc === 61 ? 0 : cc < 128 ? lookup[cc] : -1;
      const d = cd === 61 ? 0 : cd < 128 ? lookup[cd] : -1;
      if (a < 0 || b < 0 || c < 0 || d < 0 ||
          (cc === 61 && (cd !== 61 || index + 4 !== encoded.length)) ||
          (cd === 61 && index + 4 !== encoded.length)) {
        throw new Error('Compressed portfolio snapshot has invalid base64.');
      }
      const bits = (a << 18) | (b << 12) | (c << 6) | d;
      if (target < output.length) output[target++] = (bits >> 16) & 0xff;
      if (target < output.length) output[target++] = (bits >> 8) & 0xff;
      if (target < output.length) output[target++] = bits & 0xff;
    }
    return output;
  };

  const decompressLzss = (input:Uint8Array):Uint8Array => {
    if (input.length < 5) throw new Error('Compressed portfolio snapshot is truncated.');
    const expectedLength = (input[0] * 0x1000000) +
      (input[1] << 16) + (input[2] << 8) + input[3];
    if (!Number.isSafeInteger(expectedLength) || expectedLength <= 0 ||
        expectedLength > maxDecompressedBytes) {
      throw new Error('Compressed portfolio snapshot has an invalid size.');
    }

    const output = new Uint8Array(expectedLength);
    let source = 4;
    let target = 0;
    while (source < input.length && target < expectedLength) {
      const flags = input[source++];
      for (let bit = 0; bit < 8 && target < expectedLength; bit += 1) {
        if (flags & (1 << bit)) {
          if (source >= input.length) throw new Error('Compressed portfolio snapshot is truncated.');
          output[target++] = input[source++];
          continue;
        }

        if (source + 1 >= input.length) throw new Error('Compressed portfolio reference is truncated.');
        const first = input[source++];
        const second = input[source++];
        const distance = (first << 4) | (second >> 4);
        const length = (second & 0x0f) + 3;
        if (distance < 1 || distance > target || target + length > expectedLength) {
          throw new Error('Compressed portfolio snapshot contains an invalid reference.');
        }
        for (let offset = 0; offset < length; offset += 1) {
          output[target] = output[target - distance];
          target += 1;
        }
      }
    }
    if (target !== expectedLength || source !== input.length) {
      throw new Error('Compressed portfolio snapshot length does not match its header.');
    }
    return output;
  };

  return new TextDecoder('utf-8', { fatal: true }).decode(decompressLzss(decodeBase64(value)));
}

function compressLzss(input:Uint8Array):Uint8Array {
  // A literal-only stream is the worst case: one flag byte per eight input
  // bytes, plus the four-byte decompressed-length header.
  const output = new Uint8Array(input.length + Math.ceil(input.length / 8) + 4);
  const head = new Int32Array(1 << 16);
  const previous = new Int32Array(LZSS_WINDOW_SIZE + 1);
  const slotPositions = new Int32Array(LZSS_WINDOW_SIZE + 1);
  head.fill(-1);
  previous.fill(-1);
  slotPositions.fill(-1);

  output[0] = (input.length >>> 24) & 0xff;
  output[1] = (input.length >>> 16) & 0xff;
  output[2] = (input.length >>> 8) & 0xff;
  output[3] = input.length & 0xff;

  let source = 0;
  let target = 4;

  const addPosition = (position:number):void => {
    if (position + 2 >= input.length) return;
    const hash = ((input[position] << 8) ^ (input[position + 1] << 4) ^ input[position + 2]) & 0xffff;
    const slot = position % previous.length;
    previous[slot] = head[hash];
    slotPositions[slot] = position;
    head[hash] = position;
  };

  while (source < input.length) {
    const flagsIndex = target++;
    let flags = 0;

    for (let bit = 0; bit < 8 && source < input.length; bit += 1) {
      let bestLength = 0;
      let bestDistance = 0;

      if (source + LZSS_MIN_MATCH <= input.length) {
        const hash = ((input[source] << 8) ^ (input[source + 1] << 4) ^ input[source + 2]) & 0xffff;
        let candidate = head[hash];
        let checked = 0;
        const maxLength = Math.min(LZSS_MAX_MATCH, input.length - source);

        while (candidate >= 0 &&
               source - candidate <= LZSS_WINDOW_SIZE &&
               checked < LZSS_MAX_CHAIN_CANDIDATES) {
          const candidateSlot = candidate % previous.length;
          // A ring slot may have been reused after the candidate was linked.
          // Stop rather than following a stale link that could form a cycle.
          if (slotPositions[candidateSlot] !== candidate) break;
          checked += 1;
          let length = 0;
          while (length < maxLength && input[candidate + length] === input[source + length]) {
            length += 1;
          }

          if (length > bestLength) {
            bestLength = length;
            bestDistance = source - candidate;
            if (length === maxLength) break;
          }
          candidate = previous[candidateSlot];
        }
      }

      if (bestLength >= LZSS_MIN_MATCH) {
        output[target++] = (bestDistance >> 4) & 0xff;
        output[target++] = ((bestDistance & 0x0f) << 4) | (bestLength - LZSS_MIN_MATCH);
        const end = source + bestLength;
        while (source < end) addPosition(source++);
      } else {
        flags |= 1 << bit;
        output[target++] = input[source];
        addPosition(source);
        source += 1;
      }
    }

    output[flagsIndex] = flags;
  }

  return output.subarray(0, target);
}

function encodeBase64(bytes:Uint8Array):string {
  const chunks = [];
  let chunk = '';

  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index];
    const hasSecond = index + 1 < bytes.length;
    const hasThird = index + 2 < bytes.length;
    const second = hasSecond ? bytes[index + 1] : 0;
    const third = hasThird ? bytes[index + 2] : 0;

    chunk += BASE64_ALPHABET[first >> 2];
    chunk += BASE64_ALPHABET[((first & 0x03) << 4) | (second >> 4)];
    chunk += hasSecond ? BASE64_ALPHABET[((second & 0x0f) << 2) | (third >> 6)] : '=';
    chunk += hasThird ? BASE64_ALPHABET[third & 0x3f] : '=';

    if (chunk.length >= 32_768) {
      chunks.push(chunk);
      chunk = '';
    }
  }

  if (chunk) chunks.push(chunk);
  return chunks.join('');
}
