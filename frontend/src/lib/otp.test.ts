import { describe, expect, it } from 'vitest'
import { applyBackspace, applyPaste, applyTyping, sanitizeCodeChar } from './otp'
import { CODE_LENGTH } from './roomCode'

describe('OTP code input logic', () => {
  it('accepts letters and digits uppercased, rejects everything else', () => {
    expect(sanitizeCodeChar('a')).toBe('A')
    expect(sanitizeCodeChar('7')).toBe('7')
    expect(sanitizeCodeChar('-')).toBeNull()
    expect(sanitizeCodeChar(' ')).toBeNull()
    expect(sanitizeCodeChar('!')).toBeNull()
    expect(sanitizeCodeChar('ab')).toBeNull()
  })

  it('typing appends past the filled area and replaces inside it', () => {
    expect(applyTyping('', 0, 'A')).toBe('A')
    expect(applyTyping('AB', 2, 'C')).toBe('ABC')
    // Clicking an earlier box and typing overwrites just that box.
    expect(applyTyping('ABC', 1, 'X')).toBe('AXC')
    // Never longer than the box count.
    expect(applyTyping('ABCDEFGHIJKL', 12, 'Z').length).toBe(CODE_LENGTH)
  })

  it('backspace removes the box under the cursor; empty boxes are a no-op', () => {
    expect(applyBackspace('ABCD', 1)).toBe('ACD')
    expect(applyBackspace('ABCD', 3)).toBe('ABC')
    expect(applyBackspace('ABC', 3)).toBe('ABC') // empty trailing box
    expect(applyBackspace('', 0)).toBe('')
  })

  it('paste distributes a full code (hyphens and junk stripped) from the focused box', () => {
    // Pasting the grouped display form into the first box.
    const r1 = applyPaste('', 'ABCD-EFGH-JKMN', 0)
    expect(r1.code).toBe('ABCDEFGHJKMN')
    expect(r1.nextIndex).toBe(CODE_LENGTH - 1) // full — focus the last box

    // Pasting the bare code.
    expect(applyPaste('', 'abcdefgh1234', 0).code).toBe('ABCDEFGH1234')

    // Pasting a whole share URL fragment style string keeps only alphanumerics.
    expect(applyPaste('', 'https://x.app/p2p/AbC123', 0).code.length).toBeLessThanOrEqual(CODE_LENGTH)
  })

  it('paste keeps the prefix before the focused box and overwrites from there', () => {
    const r = applyPaste('AB', 'CDEF', 2)
    expect(r.code).toBe('ABCDEF')
    expect(r.nextIndex).toBe(6)
  })

  it('paste never exceeds the box count', () => {
    const r = applyPaste('', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', 0)
    expect(r.code).toHaveLength(CODE_LENGTH)
    expect(r.nextIndex).toBe(CODE_LENGTH - 1)
  })
})
