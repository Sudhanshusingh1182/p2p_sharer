import { describe, expect, it } from 'vitest'
import { exportKeyToFragment, importKeyFromFragment, decryptBytes, encryptBytes, utf8Encode } from './crypto'
import { deriveRoomFromCode, generateCode, normalizeCode } from './roomCode'

describe('room codes', () => {
  it('generates 12-character codes grouped as XXXX-XXXX-XXXX', () => {
    const code = generateCode()
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)
    expect(normalizeCode(code)).toHaveLength(12)
  })

  it('normalizes sloppy input: lowercase, spaces, stray hyphens', () => {
    const code = generateCode()
    const canonical = normalizeCode(code)
    expect(normalizeCode(code.toLowerCase())).toBe(canonical)
    expect(normalizeCode(`  ${code.slice(0, 4)} ${code.slice(5, 9)} ${code.slice(10)} `)).toBe(canonical)
    expect(normalizeCode(code.replace(/-/g, ''))).toBe(canonical)
  })

  it('rejects too-short and too-long input with friendly errors', () => {
    expect(() => normalizeCode('ABCD-EFGH')).toThrow(/missing/i)
    expect(() => normalizeCode('ABCD-EFGH-JKMN-XX')).toThrow(/only 12 characters/i)
  })

  it('rejects characters outside the alphabet (O, 0, 1, I, L)', () => {
    // 12 chars, but contains O — must fail the alphabet check, not the length.
    expect(() => normalizeCode('ABCD-EFGH-JKMO')).toThrow(/no O, 0, 1, I or L/i)
  })

  it('derives the same room and key from the same code (both peers agree)', async () => {
    const code = generateCode()
    const a = await deriveRoomFromCode(code)
    const b = await deriveRoomFromCode(code.toLowerCase())

    expect(b.roomId).toBe(a.roomId)
    expect(a.roomId).toMatch(/^[A-Za-z0-9]{6}$/)

    // The real contract: a message encrypted by one peer decrypts for the other.
    const { iv, ciphertext } = await encryptBytes(a.key, utf8Encode('hello from the code'))
    const plaintext = await decryptBytes(b.key, iv, ciphertext)
    expect(new TextDecoder().decode(plaintext)).toBe('hello from the code')
  })

  it('gives every code a different room and key', async () => {
    const a = await deriveRoomFromCode(generateCode())
    const b = await deriveRoomFromCode(generateCode())
    expect(b.roomId).not.toBe(a.roomId)

    const { iv, ciphertext } = await encryptBytes(a.key, utf8Encode('secret'))
    await expect(decryptBytes(b.key, iv, ciphertext)).rejects.toThrow()
  })

  it('derived keys round-trip through the share-URL fragment flow', async () => {
    // A code-joined peer must be able to navigate to /p2p/{id}#{fragment}
    // and import the key exactly like a link-joined peer.
    const { key } = await deriveRoomFromCode(generateCode())
    const fragment = await exportKeyToFragment(key)
    const restored = await importKeyFromFragment(fragment)

    const { iv, ciphertext } = await encryptBytes(key, utf8Encode('fragment round trip'))
    const plaintext = await decryptBytes(restored, iv, ciphertext)
    expect(new TextDecoder().decode(plaintext)).toBe('fragment round trip')
  })
})
