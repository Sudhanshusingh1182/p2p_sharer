/**
 * Dead Drop payload format (client-side only — the server never sees this
 * structure in plaintext).
 *
 * Packed layout before encryption:
 *   [4 bytes: header length, uint32 big-endian][header JSON (UTF-8)][payload]
 *
 * The packed bytes are encrypted with AES-256-GCM and the 12-byte IV is
 * prepended so the receiver can decrypt from a single stored blob:
 *   [12-byte IV][ciphertext + 16-byte GCM auth tag]
 */
import {
  decryptBytes,
  encryptBytes,
  IV_LENGTH_BYTES,
  utf8Decode,
  utf8Encode,
  type Bytes,
} from './crypto'

export type DropContent = TextDrop | FileDrop | BundleDrop

export interface TextDrop {
  kind: 'text'
  text: string
}

export interface FileDrop {
  kind: 'file'
  name: string
  mime: string
  bytes: Bytes
}

/** Text + file in one drop: the (small) text rides in the header JSON, the file bytes are the payload. */
export interface BundleDrop {
  kind: 'bundle'
  text: string
  name: string
  mime: string
  bytes: Bytes
}

interface DropHeader {
  kind: string
  name?: string
  mime?: string
  text?: string
}

const HEADER_LENGTH_BYTES = 4

/** Encrypt content into a single opaque blob ready for upload. */
export async function packDrop(key: CryptoKey, content: DropContent): Promise<Bytes> {
  const header: DropHeader =
    content.kind === 'text'
      ? { kind: 'text' }
      : content.kind === 'file'
        ? { kind: 'file', name: content.name, mime: content.mime }
        : { kind: 'bundle', text: content.text, name: content.name, mime: content.mime }
  const headerBytes = utf8Encode(JSON.stringify(header))
  const payload = content.kind === 'text' ? utf8Encode(content.text) : content.bytes

  const packed = new Uint8Array(HEADER_LENGTH_BYTES + headerBytes.length + payload.length)
  new DataView(packed.buffer).setUint32(0, headerBytes.length) // big-endian
  packed.set(headerBytes, HEADER_LENGTH_BYTES)
  packed.set(payload, HEADER_LENGTH_BYTES + headerBytes.length)

  const { iv, ciphertext } = await encryptBytes(key, packed)
  const blob = new Uint8Array(iv.length + ciphertext.length)
  blob.set(iv, 0)
  blob.set(ciphertext, iv.length)
  return blob
}

/**
 * Decrypt and unpack a stored blob.
 *
 * Throws `OperationError` if the key is wrong or the ciphertext was tampered
 * with (AES-GCM auth tag), and plain `Error`s for structurally invalid blobs.
 */
export async function unpackDrop(key: CryptoKey, blob: Bytes): Promise<DropContent> {
  if (blob.length <= IV_LENGTH_BYTES) {
    throw new Error('Drop is too small to be valid')
  }
  const iv = blob.subarray(0, IV_LENGTH_BYTES)
  const ciphertext = blob.subarray(IV_LENGTH_BYTES)
  const packed = await decryptBytes(key, iv, ciphertext)

  if (packed.length < HEADER_LENGTH_BYTES) {
    throw new Error('Drop payload is truncated')
  }
  const headerLength = new DataView(
    packed.buffer,
    packed.byteOffset,
    HEADER_LENGTH_BYTES,
  ).getUint32(0)
  if (headerLength === 0 || HEADER_LENGTH_BYTES + headerLength > packed.length) {
    throw new Error('Drop header is invalid')
  }

  let header: DropHeader
  try {
    header = JSON.parse(
      utf8Decode(packed.subarray(HEADER_LENGTH_BYTES, HEADER_LENGTH_BYTES + headerLength)),
    ) as DropHeader
  } catch {
    throw new Error('Drop header is not valid JSON')
  }

  const payload = packed.subarray(HEADER_LENGTH_BYTES + headerLength)

  if (header.kind === 'text') {
    return { kind: 'text', text: utf8Decode(payload) }
  }
  if (header.kind === 'file' && typeof header.name === 'string' && typeof header.mime === 'string') {
    return { kind: 'file', name: header.name, mime: header.mime, bytes: payload }
  }
  if (
    header.kind === 'bundle' &&
    typeof header.name === 'string' &&
    typeof header.mime === 'string' &&
    typeof header.text === 'string'
  ) {
    return { kind: 'bundle', text: header.text, name: header.name, mime: header.mime, bytes: payload }
  }
  throw new Error('Unknown drop kind')
}
