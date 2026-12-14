import { describe, expect, it } from 'vitest'
import { decryptBytes, encryptBytes, exportKeyToFragment, importKeyFromFragment, utf8Encode } from './crypto'
import { deriveDropFromCode, generateDropCode } from './dropCode'
import { packDrop, unpackDrop } from './dropFormat'
import { deriveRoomFromCode, generateCode } from './roomCode'

describe('drop codes', () => {
  it('generates 12-character codes grouped as XXXX-XXXX-XXXX', () => {
    const code = generateDropCode()
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)
  })

  it('derives a valid server-shaped drop id (10 URL-safe chars)', async () => {
    const { dropId } = await deriveDropFromCode(generateDropCode())
    expect(dropId).toMatch(/^[A-Za-z0-9]{10}$/)
  })

  it('both sides typing the same code agree on id and key', async () => {
    const code = generateDropCode()
    const a = await deriveDropFromCode(code)
    const b = await deriveDropFromCode(code.toLowerCase())

    expect(b.dropId).toBe(a.dropId)

    // The real contract: a blob packed by the creator opens for the opener.
    const blob = await packDrop(a.key, { kind: 'text', text: 'code-opened drop' })
    const unpacked = await unpackDrop(b.key, blob)
    expect(unpacked).toEqual({ kind: 'text', text: 'code-opened drop' })
  })

  it('different codes give different ids and incompatible keys', async () => {
    const a = await deriveDropFromCode(generateDropCode())
    const b = await deriveDropFromCode(generateDropCode())
    expect(b.dropId).not.toBe(a.dropId)

    const { iv, ciphertext } = await encryptBytes(a.key, utf8Encode('secret'))
    await expect(decryptBytes(b.key, iv, ciphertext)).rejects.toThrow()
  })

  it('rejects sloppy input through the shared normalizer', async () => {
    const code = generateDropCode()
    await expect(deriveDropFromCode('too short')).rejects.toThrow(/missing/i)
    // Well-formed but unknown codes must still derive (they simply address a
    // nonexistent drop) — normalization only checks shape, never existence.
    const canonical = code.replace(/-/g, '').toLowerCase()
    const derived = await deriveDropFromCode(canonical)
    expect(derived.dropId).toMatch(/^[A-Za-z0-9]{10}$/)
  })

  it('is domain-separated from room codes (same code, different derivation)', async () => {
    // A Live P2P room code and a drop code must never resolve to the same
    // id/key pair even though the alphabet and length are identical.
    const code = generateCode()
    const drop = await deriveDropFromCode(code)
    const room = await deriveRoomFromCode(code)
    expect(drop.dropId).not.toBe(room.roomId)

    const { iv, ciphertext } = await encryptBytes(drop.key, utf8Encode('mine'))
    await expect(decryptBytes(room.key, iv, ciphertext)).rejects.toThrow()
  })

  it('derived keys round-trip through the share-URL fragment flow', async () => {
    // A code-opened recipient must land on /d/{id}#{fragment} and import the
    // key exactly like a link-joined recipient.
    const { key } = await deriveDropFromCode(generateDropCode())
    const fragment = await exportKeyToFragment(key)
    const restored = await importKeyFromFragment(fragment)

    const { iv, ciphertext } = await encryptBytes(key, utf8Encode('fragment round trip'))
    const plaintext = await decryptBytes(restored, iv, ciphertext)
    expect(new TextDecoder().decode(plaintext)).toBe('fragment round trip')
  })
})
