import { describe, expect, it } from 'vitest'
import { generateKey, utf8Encode, type Bytes } from './crypto'
import {
  chunkBytes,
  CHUNK_BYTES,
  decodeFrame,
  encodeDone,
  encodeFileHeader,
  encodeFrame,
  encryptFrame,
  decryptFrame,
  HEADER_BYTES,
  MSG_DONE,
  MSG_FILE_CHUNK,
  MSG_FILE_HEADER,
  MSG_TEXT,
  parseDone,
  parseFileHeader,
  sha256Hex,
} from './protocol'

const iv = (fill = 7): Bytes => new Uint8Array(12).fill(fill) as Bytes
const ct = (len = 32): Bytes => new Uint8Array(len).fill(9) as Bytes

describe('frame encoding', () => {
  it('round-trips every message type through encode/decode', () => {
    for (const type of [MSG_TEXT, MSG_FILE_HEADER, MSG_FILE_CHUNK, MSG_DONE] as const) {
      const frame = encodeFrame(type, 3, 10, iv(), ct())
      const decoded = decodeFrame(frame)!
      expect(decoded).not.toBeNull()
      expect(decoded.type).toBe(type)
      expect(decoded.chunkIndex).toBe(3)
      expect(decoded.totalChunks).toBe(10)
      expect(Array.from(decoded.iv)).toEqual(Array.from(iv()))
      expect(Array.from(decoded.ciphertext)).toEqual(Array.from(ct()))
    }
  })

  it('lays out the 21-byte header exactly per spec', () => {
    const payload = new Uint8Array(20).fill(9) as Bytes // 4 plaintext + 16-byte tag
    const frame = encodeFrame(MSG_FILE_CHUNK, 0x01020304, 0x0a0b0c0d, iv(1), payload)
    expect(frame.length).toBe(HEADER_BYTES + 20)
    const view = new DataView(frame.buffer)
    expect(view.getUint8(0)).toBe(MSG_FILE_CHUNK)
    expect(view.getUint32(1)).toBe(0x01020304) // big-endian chunk index
    expect(view.getUint32(5)).toBe(0x0a0b0c0d) // big-endian total chunks
    expect(Array.from(frame.subarray(9, 21))).toEqual(Array.from(iv(1)))
    expect(Array.from(frame.subarray(21))).toEqual(Array.from(payload))
  })

  it('rejects structurally impossible frames on encode', () => {
    expect(() => encodeFrame(0x09 as never, 0, 1, iv(), ct())).toThrow('unknown message type')
    expect(() => encodeFrame(MSG_TEXT, 0, 1, new Uint8Array(11) as Bytes, ct())).toThrow('IV')
    expect(() => encodeFrame(MSG_TEXT, 0, 1, iv(), new Uint8Array(8) as Bytes)).toThrow('tag')
    expect(() => encodeFrame(MSG_TEXT, 5, 5, iv(), ct())).toThrow('not below total')
    expect(() => encodeFrame(MSG_TEXT, -1, 1, iv(), ct())).toThrow('range')
  })

  it('rejects malformed frames on decode instead of throwing', () => {
    const good = encodeFrame(MSG_TEXT, 0, 1, iv(), ct())
    expect(decodeFrame(good.subarray(0, HEADER_BYTES))).toBeNull() // header only
    expect(decodeFrame(new Uint8Array(5) as Bytes)).toBeNull() // far too short

    const badType = good.slice()
    badType[0] = 0x7f
    expect(decodeFrame(badType)).toBeNull()

    const pastEnd = good.slice()
    new DataView(pastEnd.buffer).setUint32(1, 9) // index 9 >= total 1
    expect(decodeFrame(pastEnd)).toBeNull()

    expect(decodeFrame(new Uint8Array(0) as Bytes)).toBeNull()
  })
})

describe('frame crypto', () => {
  it('encrypts and decrypts payloads with per-frame IVs', async () => {
    const key = await generateKey()
    const plaintext = utf8Encode('chunk payload')

    const a = await encryptFrame(key, MSG_TEXT, 0, 1, plaintext)
    const b = await encryptFrame(key, MSG_TEXT, 0, 1, plaintext)
    expect(Array.from(a.subarray(9, 21))).not.toEqual(Array.from(b.subarray(9, 21))) // fresh IV

    const frame = decodeFrame(a)!
    expect(new TextDecoder().decode(await decryptFrame(key, frame))).toBe('chunk payload')
  })

  it('fails authentication when the ciphertext is tampered', async () => {
    const key = await generateKey()
    const wire = await encryptFrame(key, MSG_FILE_CHUNK, 2, 5, utf8Encode('important'))
    wire[wire.length - 1]! ^= 0xff
    await expect(decryptFrame(key, decodeFrame(wire)!)).rejects.toThrow()
  })
})

describe('chunking', () => {
  it('slices at 16 KB boundaries', () => {
    const data = new Uint8Array(CHUNK_BYTES * 2 + 100)
    const chunks = chunkBytes(data)
    expect(chunks).toHaveLength(3)
    expect(chunks[0]!.length).toBe(CHUNK_BYTES)
    expect(chunks[1]!.length).toBe(CHUNK_BYTES)
    expect(chunks[2]!.length).toBe(100)
    // Views, not copies: reassembling yields identical bytes.
    const joined = new Uint8Array(data.length)
    let offset = 0
    for (const c of chunks) {
      joined.set(c, offset)
      offset += c.length
    }
    expect(Array.from(joined)).toEqual(Array.from(data))
  })

  it('handles exact multiples and empty input', () => {
    expect(chunkBytes(new Uint8Array(0))).toHaveLength(0)
    expect(chunkBytes(new Uint8Array(CHUNK_BYTES))).toHaveLength(1)
    expect(chunkBytes(new Uint8Array(CHUNK_BYTES * 4))).toHaveLength(4)
  })
})

describe('integrity hashing', () => {
  it('computes SHA-256 as lowercase hex', async () => {
    // sha256("") — the canonical NIST test vector.
    expect(await sha256Hex(new Uint8Array(0))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    const bytes = new Uint8Array([1, 2, 3]) as Bytes
    expect(await sha256Hex(bytes)).toMatch(/^[0-9a-f]{64}$/)
  })
})

describe('file header payload', () => {
  const header = {
    id: 'a1b2c3d4',
    name: 'report.pdf',
    mime: 'application/pdf',
    size: 40_000,
    sha256: 'f'.repeat(64),
    totalChunks: 3,
  }

  it('round-trips through JSON', () => {
    expect(parseFileHeader(encodeFileHeader(header))).toEqual(header)
  })

  it('rejects malformed or hostile metadata', () => {
    expect(parseFileHeader(utf8Encode('not json'))).toBeNull()
    expect(parseFileHeader(utf8Encode('null'))).toBeNull()
    expect(parseFileHeader(utf8Encode('{}'))).toBeNull()

    // Chunk count inconsistent with the declared size (mis-allocation attack).
    expect(
      parseFileHeader(encodeFileHeader({ ...header, totalChunks: 99 })),
    ).toBeNull()

    // Wrong hash format.
    expect(
      parseFileHeader(encodeFileHeader({ ...header, sha256: 'zz' })),
    ).toBeNull()

    // Path-like name is fine (we never write to disk), but must be a string.
    expect(
      parseFileHeader(encodeFileHeader({ ...header, name: 42 as never })),
    ).toBeNull()
  })

  it('accepts an empty file (0 chunks)', () => {
    const empty = { ...header, size: 0, totalChunks: 0, sha256: 'a'.repeat(64) }
    expect(parseFileHeader(encodeFileHeader(empty))).toEqual(empty)
  })
})

describe('done/ack payload', () => {
  it('round-trips acks', () => {
    expect(parseDone(encodeDone({ id: 'x1', status: 'ok' }))).toEqual({
      id: 'x1',
      status: 'ok',
    })
    expect(parseDone(encodeDone({ id: 'x1' }))).toEqual({ id: 'x1', status: undefined })
  })

  it('rejects malformed acks and unknown statuses', () => {
    expect(parseDone(utf8Encode('{'))).toBeNull()
    expect(parseDone(utf8Encode('{"id":"x","status":"hacked"}'))).toBeNull()
    expect(parseDone(utf8Encode('{"status":"ok"}'))).toBeNull()
  })
})

describe('wire-level round trip', () => {
  it('encrypts a 16 KB chunk and recovers it exactly', async () => {
    const key = await generateKey()
    const chunk = new Uint8Array(CHUNK_BYTES).map((_, i) => i % 256) as Bytes
    const wire = await encryptFrame(key, MSG_FILE_CHUNK, 0, 1, chunk)
    const back = await decryptFrame(key, decodeFrame(wire)!)
    expect(back.length).toBe(CHUNK_BYTES)
    expect(Array.from(back.subarray(0, 256))).toEqual(
      Array.from(new Uint8Array(256).map((_, i) => i)),
    )
  })

  it('a frame from a different key never decrypts', async () => {
    const keyA = await generateKey()
    const keyB = await generateKey()
    const wire = await encryptFrame(keyA, MSG_TEXT, 0, 1, utf8Encode('secret'))
    await expect(decryptFrame(keyB, decodeFrame(wire)!)).rejects.toThrow()
  })
})
