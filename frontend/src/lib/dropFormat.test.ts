import { describe, expect, it } from 'vitest'
import { generateKey, type Bytes } from './crypto'
import { packDrop, unpackDrop } from './dropFormat'

function randomBytes(length: number): Bytes {
  const bytes = new Uint8Array(length)
  const MAX_CALL_SIZE = 65536
  for (let offset = 0; offset < length; offset += MAX_CALL_SIZE) {
    crypto.getRandomValues(bytes.subarray(offset, Math.min(offset + MAX_CALL_SIZE, length)))
  }
  return bytes
}

describe('dead drop payload format', () => {
  it('round-trips a text drop', async () => {
    const key = await generateKey()
    const text = 'Meet at noon at the usual place 🔐 — 日本語 café'

    const blob = await packDrop(key, { kind: 'text', text })
    const unpacked = await unpackDrop(key, blob)

    expect(unpacked).toEqual({ kind: 'text', text })
  })

  it('round-trips a file drop with metadata and exact bytes', async () => {
    const key = await generateKey()
    const bytes = randomBytes(1024 * 1024) // 1 MB

    const blob = await packDrop(key, { kind: 'file', name: 'секрет.png', mime: 'image/png', bytes })
    const unpacked = await unpackDrop(key, blob)

    expect(unpacked.kind).toBe('file')
    if (unpacked.kind === 'file') {
      expect(unpacked.name).toBe('секрет.png')
      expect(unpacked.mime).toBe('image/png')
      expect(unpacked.bytes).toEqual(bytes)
    }
  })

  it('round-trips a bundle (text + file together) with exact bytes', async () => {
    const key = await generateKey()
    const bytes = randomBytes(4096)
    const text = 'Report attached — delete after reading 🔥'

    const blob = await packDrop(key, { kind: 'bundle', text, name: 'report.pdf', mime: 'application/pdf', bytes })
    const unpacked = await unpackDrop(key, blob)

    expect(unpacked.kind).toBe('bundle')
    if (unpacked.kind === 'bundle') {
      expect(unpacked.text).toBe(text)
      expect(unpacked.name).toBe('report.pdf')
      expect(unpacked.mime).toBe('application/pdf')
      expect(unpacked.bytes).toEqual(bytes)
    }
  })

  it('keeps old single-kind drops readable after the bundle format was added', async () => {
    // Drops created before this format change used kind 'text'/'file' only —
    // the receiver must still open them.
    const key = await generateKey()
    const textBlob = await packDrop(key, { kind: 'text', text: 'legacy drop' })
    expect(await unpackDrop(key, textBlob)).toEqual({ kind: 'text', text: 'legacy drop' })

    const bytes = randomBytes(64)
    const fileBlob = await packDrop(key, { kind: 'file', name: 'old.txt', mime: 'text/plain', bytes })
    const oldFile = await unpackDrop(key, fileBlob)
    expect(oldFile.kind).toBe('file')
  })

  it('produces opaque output: the packed plaintext never appears in the blob', async () => {
    const key = await generateKey()
    const marker = 'SECRET-MARKER-XYZ'

    const blob = await packDrop(key, { kind: 'text', text: marker })
    const asText = String.fromCharCode(...blob.subarray(0, Math.min(blob.length, 4096)))
    expect(asText).not.toContain(marker)
    expect(asText).not.toContain('text') // header JSON is encrypted too
  })

  it('rejects a drop encrypted with a different key', async () => {
    const key = await generateKey()
    const impostorKey = await generateKey()

    const blob = await packDrop(key, { kind: 'text', text: 'for my eyes only' })

    await expect(unpackDrop(impostorKey, blob)).rejects.toMatchObject({ name: 'OperationError' })
  })

  it('rejects tampered ciphertext', async () => {
    const key = await generateKey()
    const blob = await packDrop(key, { kind: 'text', text: 'tamper me' })

    const tampered = blob.slice()
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0x01

    await expect(unpackDrop(key, tampered)).rejects.toMatchObject({ name: 'OperationError' })
  })

  it('rejects truncated and garbage blobs with clear errors', async () => {
    const key = await generateKey()

    await expect(unpackDrop(key, new Uint8Array(8))).rejects.toThrow(/too small/)

    const garbage = randomBytes(64)
    await expect(unpackDrop(key, garbage)).rejects.toMatchObject({ name: 'OperationError' })
  })
})
