/**
 * Pure helpers for the OTP-style 12-box code input.
 *
 * The UI renders one box per code character with a `-` separator after every
 * four boxes (like SMS verification forms). These functions keep the boxes in
 * sync: typing replaces/advances, backspace removes, and a paste of a whole
 * code distributes across the boxes.
 *
 * Kept free of DOM/React so the behavior is unit-testable.
 */
import { CODE_LENGTH } from './roomCode'

/**
 * A single typed character, uppercased, or `null` when it cannot be part of a
 * code. Digits and letters only — hyphens/spacing are handled by paste.
 * (Characters like O/0/1/I/L are accepted here and rejected later by
 * `normalizeCode` with a friendly message, so the user sees what they typed.)
 */
export function sanitizeCodeChar(ch: string): string | null {
  const up = ch.toUpperCase()
  return /^[A-Z0-9]$/.test(up) ? up : null
}

export interface PasteResult {
  /** The code after distributing the pasted characters. */
  code: string
  /** Box index to focus after the paste. */
  nextIndex: number
}

/**
 * Merge pasted text into the code starting at `startIndex`.
 *
 * Non-alphanumeric characters are stripped (users paste `XXXX-XXXX-XXXX` or
 * the full URL fragment alike), and the result is capped at {@link CODE_LENGTH}.
 * Characters before `startIndex` are preserved; from there the paste overwrites.
 */
export function applyPaste(current: string, text: string, startIndex: number): PasteResult {
  const pasted = text.toUpperCase().replace(/[^A-Z0-9]/g, '')
  const prefix = current.slice(0, Math.max(0, Math.min(startIndex, current.length)))
  const code = (prefix + pasted).slice(0, CODE_LENGTH)
  return { code, nextIndex: Math.min(code.length, CODE_LENGTH - 1) }
}

/**
 * Apply one typed character at `index` of the current (compacted) code.
 * Typing beyond the filled area appends; typing over an existing box replaces.
 */
export function applyTyping(current: string, index: number, char: string): string {
  if (index >= current.length) return (current + char).slice(0, CODE_LENGTH)
  const chars = current.split('')
  chars[index] = char
  return chars.join('')
}

/**
 * Backspace at `index`: removes that box's character (later ones shift left);
 * on an empty trailing box just moves the cursor back — the caller focuses
 * `index - 1` without changing the code.
 */
export function applyBackspace(current: string, index: number): string {
  if (index >= current.length || index < 0) return current
  return current.slice(0, index) + current.slice(index + 1)
}
