/**
 * Shared client-side cryptographic engine (Milestone 1).
 *
 * All encryption happens strictly inside the browser via the native Web Crypto
 * API. The Spring Boot backend only ever observes opaque ciphertext and never
 * sees plaintext, filenames, or keys (zero-knowledge boundary).
 *
 * Primitive: AES-256-GCM (authenticated encryption — confidentiality + tamper
 * detection) with a fresh, cryptographically random 96-bit IV per message.
 */

/**
 * ArrayBuffer-backed byte array. TS >= 5.7 distinguishes `Uint8Array<ArrayBuffer>`
 * from `Uint8Array<ArrayBufferLike>` (which may be SharedArrayBuffer-backed);
 * the DOM's `BufferSource` only accepts the former, which is all we ever use.
 */
export type Bytes = Uint8Array<ArrayBuffer>

/** AES-GCM standardized IV/nonce length: 96 bits (12 bytes). */
export const IV_LENGTH_BYTES = 12

/** AES-GCM authentication tag length in bits (appended to every ciphertext). */
const TAG_LENGTH_BITS = 128

/** Raw key length for AES-256 (32 bytes). */
const KEY_RAW_BYTES = 32

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

/**
 * Generate a fresh AES-256-GCM key. Extractable so it can be exported into the
 * `#fragment` of a share URL (the fragment never leaves the browser).
 */
export async function generateKey(): Promise<CryptoKey> {
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: KEY_RAW_BYTES * 8 }, true, [
    'encrypt',
    'decrypt',
  ])
}

/**
 * Export a key as unpadded Base64URL for the `#fragment` part of a share URL,
 * e.g. `https://app.com/p2p/{roomId}#{base64UrlKey}`.
 */
export async function exportKeyToFragment(key: CryptoKey): Promise<string> {
  const raw = await crypto.subtle.exportKey('raw', key)
  return bytesToBase64Url(new Uint8Array(raw))
}

/**
 * Rebuild a key from a share-URL fragment. Accepts the fragment with or
 * without a leading `#`. Throws on malformed input so callers can surface a
 * clear "bad link" error instead of a cryptic OperationError.
 */
export async function importKeyFromFragment(fragment: string): Promise<CryptoKey> {
  const trimmed = fragment.startsWith('#') ? fragment.slice(1) : fragment

  let raw: Bytes
  try {
    raw = base64UrlToBytes(trimmed)
  } catch {
    throw new Error('Invalid key fragment: not valid Base64URL')
  }
  if (raw.length !== KEY_RAW_BYTES) {
    throw new Error(`Invalid key fragment: expected ${KEY_RAW_BYTES} bytes, got ${raw.length}`)
  }

  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, true, ['encrypt', 'decrypt'])
}

export interface EncryptedBytes {
  /** Fresh 12-byte IV — unique per message, must travel alongside the ciphertext. */
  iv: Bytes
  /** Ciphertext including the 16-byte GCM authentication tag. */
  ciphertext: Bytes
}

/**
 * Encrypt bytes with AES-256-GCM using a fresh random 96-bit IV on every call.
 * IVs are never reused with the same key.
 */
export async function encryptBytes(key: CryptoKey, data: BufferSource): Promise<EncryptedBytes> {
  const iv: Bytes = crypto.getRandomValues(new Uint8Array(IV_LENGTH_BYTES))
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, tagLength: TAG_LENGTH_BITS },
    key,
    data,
  )
  return { iv, ciphertext: new Uint8Array(ciphertext) }
}

/**
 * Decrypt AES-256-GCM bytes. Rejects with `OperationError` if either the
 * ciphertext or the IV was tampered with (GCM authentication tag failure).
 */
export async function decryptBytes(
  key: CryptoKey,
  iv: Bytes,
  ciphertext: BufferSource,
): Promise<Bytes> {
  if (iv.length !== IV_LENGTH_BYTES) {
    throw new Error(`Invalid IV: expected ${IV_LENGTH_BYTES} bytes, got ${iv.length}`)
  }
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, tagLength: TAG_LENGTH_BITS },
    key,
    ciphertext,
  )
  return new Uint8Array(plaintext)
}

/**
 * SHA-256 digest — computed over the plaintext file before chunking and
 * verified after reassembly on the receiver (file integrity).
 */
export async function sha256(data: BufferSource): Promise<Bytes> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data))
}

/** Encode a UTF-8 string to bytes. */
export function utf8Encode(text: string): Bytes {
  return utf8Encoder.encode(text)
}

/** Decode bytes back to a UTF-8 string. */
export function utf8Decode(data: BufferSource): string {
  return utf8Decoder.decode(data)
}

/** Encode bytes as unpadded Base64URL (`+`/`/` → `-`/`_`, padding stripped). */
export function bytesToBase64Url(bytes: Uint8Array): string {
  // Convert in 32 KB chunks: String.fromCharCode(...bigArray) can overflow the
  // call stack. Keys are tiny, but keep this safe for arbitrary input.
  const CHUNK_SIZE = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK_SIZE))
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Decode unpadded Base64URL back to bytes. Throws on invalid input. */
export function base64UrlToBytes(value: string): Bytes {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}
