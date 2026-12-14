/**
 * Binary wire protocol for live P2P traffic (Milestone 4).
 *
 * Every message on the data channel is one frame with a fixed 21-byte
 * header followed by AES-256-GCM ciphertext (the DTLS layer protects the
 * transport; this layer keeps the key and the plaintext semantics out of
 * the signaling server's reach and detects tampering end-to-end):
 *
 * ```
 * byte  0      : message type (0x01 text, 0x02 file header, 0x03 chunk, 0x04 done/ack)
 * bytes 1-4    : chunk index   (Uint32 big-endian, 0-based)
 * bytes 5-8    : total chunks  (Uint32 big-endian)
 * bytes 9-20   : AES-GCM IV    (96-bit, unique per frame)
 * bytes 21-end : ciphertext + 16-byte GCM auth tag
 * ```
 *
 * Files are sliced into 16 KB plaintext chunks — the universal safe
 * payload floor across Chrome, Firefox, and Safari (SCTP message-size
 * limits; Base64/JSON would also bloat the payload by ~33%).
 */
import {
  decryptBytes,
  encryptBytes,
  IV_LENGTH_BYTES,
  sha256,
  utf8Encode,
  type Bytes,
} from './crypto'

/** Fixed header size in bytes. */
export const HEADER_BYTES = 21

/** Plaintext bytes per file chunk (16 KB — safe SCTP payload floor). */
export const CHUNK_BYTES = 16 * 1024

/** AES-GCM auth tag appended to every ciphertext. */
export const TAG_BYTES = 16

export const MSG_TEXT = 0x01
export const MSG_FILE_HEADER = 0x02
export const MSG_FILE_CHUNK = 0x03
export const MSG_DONE = 0x04

export type MessageType =
  | typeof MSG_TEXT
  | typeof MSG_FILE_HEADER
  | typeof MSG_FILE_CHUNK
  | typeof MSG_DONE

const VALID_TYPES: ReadonlySet<number> = new Set([
  MSG_TEXT,
  MSG_FILE_HEADER,
  MSG_FILE_CHUNK,
  MSG_DONE,
])

export interface Frame {
  type: MessageType
  chunkIndex: number
  totalChunks: number
  iv: Bytes
  ciphertext: Bytes
}

/** Metadata sent (encrypted) as the first frame of every file transfer. */
export interface FileHeader {
  /** Random transfer id so acks can be matched to the right send. */
  id: string
  name: string
  mime: string
  size: number
  /** Lowercase hex SHA-256 of the *plaintext* file, verified on receipt. */
  sha256: string
  /** Number of chunk frames that follow (0 for an empty file). */
  totalChunks: number
}

/** Outcome reported back by the receiver in a DONE frame. */
export type TransferStatus = 'ok' | 'hash_mismatch' | 'bad_frame'

export interface DonePayload {
  id: string
  status?: TransferStatus
}

function assertU32(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`${field} out of range: ${value}`)
  }
}

/** Encode one frame; throws on structurally impossible values. */
export function encodeFrame(
  type: MessageType,
  chunkIndex: number,
  totalChunks: number,
  iv: Bytes,
  ciphertext: Bytes,
): Bytes {
  if (!VALID_TYPES.has(type)) throw new RangeError(`unknown message type: ${type}`)
  if (iv.length !== IV_LENGTH_BYTES) throw new RangeError(`IV must be ${IV_LENGTH_BYTES} bytes`)
  if (ciphertext.length < TAG_BYTES) throw new RangeError('ciphertext shorter than GCM tag')
  assertU32(chunkIndex, 'chunkIndex')
  assertU32(totalChunks, 'totalChunks')
  if (chunkIndex >= totalChunks) {
    throw new RangeError(`chunk index ${chunkIndex} not below total ${totalChunks}`)
  }

  const frame = new Uint8Array(HEADER_BYTES + ciphertext.length)
  const view = new DataView(frame.buffer)
  view.setUint8(0, type)
  view.setUint32(1, chunkIndex)
  view.setUint32(5, totalChunks)
  frame.set(iv, 9)
  frame.set(ciphertext, HEADER_BYTES)
  return frame
}

/**
 * Decode a received frame. Returns `null` for anything structurally
 * invalid (short, unknown type, index past total) — callers drop those
 * before attempting decryption.
 */
export function decodeFrame(bytes: Bytes): Frame | null {
  if (bytes.length < HEADER_BYTES + TAG_BYTES) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const type = view.getUint8(0)
  if (!VALID_TYPES.has(type)) return null
  const chunkIndex = view.getUint32(1)
  const totalChunks = view.getUint32(5)
  if (chunkIndex >= totalChunks) return null
  return {
    type: type as MessageType,
    chunkIndex,
    totalChunks,
    iv: bytes.subarray(9, HEADER_BYTES),
    ciphertext: bytes.subarray(HEADER_BYTES),
  }
}

/** Encrypt a plaintext payload into a ready-to-send frame. */
export async function encryptFrame(
  key: CryptoKey,
  type: MessageType,
  chunkIndex: number,
  totalChunks: number,
  plaintext: Bytes,
): Promise<Bytes> {
  const { iv, ciphertext } = await encryptBytes(key, plaintext)
  return encodeFrame(type, chunkIndex, totalChunks, iv, ciphertext)
}

/** Decrypt a decoded frame's payload; rejects on GCM auth failure. */
export function decryptFrame(key: CryptoKey, frame: Frame): Promise<Bytes> {
  return decryptBytes(key, frame.iv, frame.ciphertext)
}

/** Split plaintext into ≤16 KB chunk views (no copies). */
export function chunkBytes(data: Bytes, chunkSize: number = CHUNK_BYTES): Bytes[] {
  const chunks: Bytes[] = []
  for (let offset = 0; offset < data.length; offset += chunkSize) {
    chunks.push(data.subarray(offset, Math.min(offset + chunkSize, data.length)))
  }
  return chunks
}

/** Reassemble chunk views into one contiguous buffer. */
export function concatBytes(parts: Bytes[]): Bytes {
  let total = 0
  for (const part of parts) total += part.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/** Lowercase hex encoding (for the SHA-256 integrity field). */
export function bytesToHex(bytes: Uint8Array): string {
  let hex = ''
  for (const b of bytes) hex += b.toString(16).padStart(2, '0')
  return hex
}

/** SHA-256 of the plaintext file as lowercase hex. */
export async function sha256Hex(data: Bytes): Promise<string> {
  return bytesToHex(await sha256(data))
}

/** Serialize the file-header payload (encrypted inside a MSG_FILE_HEADER frame). */
export function encodeFileHeader(header: FileHeader): Bytes {
  return utf8Encode(JSON.stringify(header))
}

/**
 * Parse and validate a file-header payload. Rejects malformed JSON and
 * inconsistent metadata (chunk count must match the declared size), so a
 * hostile peer cannot make the receiver mis-allocate or loop.
 */
export function parseFileHeader(bytes: Bytes): FileHeader | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const h = parsed as Record<string, unknown>
  if (typeof h.id !== 'string' || h.id.length === 0 || h.id.length > 64) return null
  if (typeof h.name !== 'string' || h.name.length === 0 || h.name.length > 255) return null
  if (typeof h.mime !== 'string' || h.mime.length > 255) return null
  if (typeof h.size !== 'number' || !Number.isInteger(h.size) || h.size < 0) return null
  if (typeof h.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(h.sha256)) return null
  if (
    typeof h.totalChunks !== 'number' ||
    !Number.isInteger(h.totalChunks) ||
    h.totalChunks < 0
  ) {
    return null
  }
  // The declared chunk count must be exactly what the size implies.
  if (h.totalChunks !== Math.ceil(h.size / CHUNK_BYTES)) return null
  return {
    id: h.id,
    name: h.name,
    mime: h.mime,
    size: h.size,
    sha256: h.sha256,
    totalChunks: h.totalChunks,
  }
}

/** Serialize a DONE/ack payload. */
export function encodeDone(payload: DonePayload): Bytes {
  return utf8Encode(JSON.stringify(payload))
}

/** Parse a DONE/ack payload; null when malformed or of an unknown status. */
export function parseDone(bytes: Bytes): DonePayload | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const p = parsed as Record<string, unknown>
  if (typeof p.id !== 'string' || p.id.length === 0 || p.id.length > 64) return null
  const status = p.status
  if (status !== undefined && status !== 'ok' && status !== 'hash_mismatch' && status !== 'bad_frame') {
    return null
  }
  return { id: p.id, status: status as TransferStatus | undefined }
}
