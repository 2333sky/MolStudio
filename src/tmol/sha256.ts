/**
 * SHA-256 through WebCrypto — the digest that gates every structure switch.
 *
 * A TMol edit only replaces what the scene displays once the bytes of the
 * returned artifact hash to the digest the backend reported, so this helper is
 * part of the trust path and must never fall back to a weaker hash.
 */

function subtle(): SubtleCrypto {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj?.subtle) {
    throw new Error(
      'SHA-256 verification needs WebCrypto (crypto.subtle), which this browser context does not expose.',
    );
  }
  return cryptoObj.subtle;
}

function toBytes(input: string | Uint8Array | ArrayBuffer): Uint8Array<ArrayBuffer> {
  if (typeof input === 'string') return new TextEncoder().encode(input);
  if (input instanceof Uint8Array) {
    // Copy into a plain ArrayBuffer view so the digest input is a BufferSource.
    const copy = new Uint8Array(input.byteLength);
    copy.set(input);
    return copy;
  }
  return new Uint8Array(input);
}

/** Lower-case hex SHA-256 of the given text or bytes. */
export async function sha256Hex(input: string | Uint8Array | ArrayBuffer): Promise<string> {
  const digest = await subtle().digest('SHA-256', toBytes(input));
  const bytes = new Uint8Array(digest);
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

/** True when `a` and `b` are the same digest (case- and whitespace-insensitive). */
export function digestsMatch(a: string, b: string): boolean {
  return normalizeDigest(a) === normalizeDigest(b) && normalizeDigest(a).length === 64;
}

export function normalizeDigest(value: string): string {
  return value.trim().toLowerCase().replace(/^sha-?256:/, '');
}
