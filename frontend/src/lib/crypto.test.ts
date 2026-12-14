import { describe, expect, it } from 'vitest'
import {
  base64UrlToBytes,
  bytesToBase64Url,
  decryptBytes,
  encryptBytes,
  exportKeyToFragment,
  generateKey,
  importKeyFromFragment,
  IV_LENGTH_BYTES,
  sha256,
  utf8Decode,
  utf8Encode,
  type Bytes,
} from './crypto'

/** Fill a large buffer with random bytes (getRandomValues caps at 64 KiB per call). */
function randomBytes(length: number): Bytes {
  const bytes = new Uint8Array(length)
  const MAX_CALL_SIZE = 65536
  for (let offset = 0; offset < length; offset += MAX_CALL_SIZE) {
    crypto.getRandomValues(bytes.subarray(offset, Math.min(offset + MAX_CALL_SIZE, length)))
  }
  return bytes
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

describe('AES-256-GCM engine', () => {
  it('round-trips a UTF-8 string through encrypt/decrypt', async () => {
    const key = await generateKey()
    const plaintext = 'Hello, zero-knowledge world! 🔐 日本語 — café'

    const { iv, ciphertext } = await encryptBytes(key, utf8Encode(plaintext))
    const decrypted = await decryptBytes(key, iv, ciphertext)

    expect(iv).toHaveLength(IV_LENGTH_BYTES)
    expect(utf8Decode(decrypted)).toBe(plaintext)
  })

  it('round-trips a 5 MB random ArrayBuffer', async () => {
    const key = await generateKey()
    const data = randomBytes(5 * 1024 * 1024)

    const { iv, ciphertext } = await encryptBytes(key, data)
    const decrypted = await decryptBytes(key, iv, ciphertext)

    expect(decrypted).toHaveLength(data.length)
    expect(decrypted).toEqual(data)
  })

  it('rejects a flipped payload byte (GCM auth tag)', async () => {
    const key = await generateKey()
    const { iv, ciphertext } = await encryptBytes(key, utf8Encode('secret payload'))

    const tampered = ciphertext.slice()
    tampered[0] = tampered[0]! ^ 0x01

    await expect(decryptBytes(key, iv, tampered)).rejects.toMatchObject({
      name: 'OperationError',
    })
  })

  it('rejects a flipped authentication tag', async () => {
    const key = await generateKey()
    const { iv, ciphertext } = await encryptBytes(key, utf8Encode('secret payload'))

    const tampered = ciphertext.slice()
    tampered[tampered.length - 1] = tampered[tampered.length - 1]! ^ 0x01

    await expect(decryptBytes(key, iv, tampered)).rejects.toMatchObject({
      name: 'OperationError',
    })
  })

  it('rejects decryption with a different key', async () => {
    const originalKey = await generateKey()
    const impostorKey = await generateKey()
    const { iv, ciphertext } = await encryptBytes(originalKey, utf8Encode('for my eyes only'))

    await expect(decryptBytes(impostorKey, iv, ciphertext)).rejects.toMatchObject({
      name: 'OperationError',
    })
  })

  it('uses a fresh 12-byte IV and unique ciphertext for every encryption', async () => {
    const key = await generateKey()
    const data = utf8Encode('same message, same key')

    const first = await encryptBytes(key, data)
    const second = await encryptBytes(key, data)

    expect(first.iv).toHaveLength(IV_LENGTH_BYTES)
    expect(second.iv).toHaveLength(IV_LENGTH_BYTES)
    expect(first.iv).not.toEqual(second.iv)
    expect(first.ciphertext).not.toEqual(second.ciphertext)

    // Both still decrypt correctly.
    expect(utf8Decode(await decryptBytes(key, first.iv, first.ciphertext))).toBe(
      'same message, same key',
    )
    expect(utf8Decode(await decryptBytes(key, second.iv, second.ciphertext))).toBe(
      'same message, same key',
    )
  })

  it('rejects an IV of the wrong length', async () => {
    const key = await generateKey()
    const { ciphertext } = await encryptBytes(key, utf8Encode('x'))

    await expect(decryptBytes(key, new Uint8Array(8), ciphertext)).rejects.toThrow(
      /Invalid IV/,
    )
  })
})

describe('URL fragment key sharing', () => {
  it('exports an unpadded, URL-safe Base64URL fragment', async () => {
    const key = await generateKey()
    const fragment = await exportKeyToFragment(key)

    expect(fragment).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(fragment).not.toContain('=')
    expect(fragment).not.toContain('+')
    expect(fragment).not.toContain('/')
  })

  it('round-trips the key via fragment and decrypts across "devices"', async () => {
    const senderKey = await generateKey()
    const fragment = await exportKeyToFragment(senderKey)

    // Receiver rebuilds the key from the link (with and without leading '#').
    const receiverKey = await importKeyFromFragment(`#${fragment}`)
    const receiverKeyNoHash = await importKeyFromFragment(fragment)

    const { iv, ciphertext } = await encryptBytes(senderKey, utf8Encode('paired!'))
    expect(utf8Decode(await decryptBytes(receiverKey, iv, ciphertext))).toBe('paired!')

    const again = await encryptBytes(senderKey, utf8Encode('paired again!'))
    expect(utf8Decode(await decryptBytes(receiverKeyNoHash, again.iv, again.ciphertext))).toBe(
      'paired again!',
    )
  })

  it('rejects malformed key fragments with a clear error', async () => {
    await expect(importKeyFromFragment('not valid base64!!')).rejects.toThrow(
      /Invalid key fragment/,
    )
    await expect(importKeyFromFragment('short')).rejects.toThrow(/Invalid key fragment/)
  })
})

describe('Base64URL helpers', () => {
  it('round-trips arbitrary bytes', () => {
    const bytes = randomBytes(1024)
    const encoded = bytesToBase64Url(bytes)

    expect(encoded).not.toContain('=')
    expect(base64UrlToBytes(encoded)).toEqual(bytes)
  })

  it('handles empty input', () => {
    expect(bytesToBase64Url(new Uint8Array(0))).toBe('')
    expect(base64UrlToBytes('')).toEqual(new Uint8Array(0))
  })
})

describe('SHA-256 integrity hash', () => {
  it('matches known test vectors', async () => {
    expect(toHex(await sha256(utf8Encode('')))).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
    expect(toHex(await sha256(utf8Encode('abc')))).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    )
  })

  it('produces a stable 32-byte digest for a 5 MB buffer', async () => {
    const data = randomBytes(5 * 1024 * 1024)
    const first = await sha256(data)
    const second = await sha256(data)

    expect(first).toHaveLength(32)
    expect(first).toEqual(second)
  })
})
