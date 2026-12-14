import { useEffect, useRef, type ClipboardEvent, type KeyboardEvent } from 'react'
import { applyBackspace, applyPaste, applyTyping, sanitizeCodeChar } from '../lib/otp'
import { CODE_LENGTH } from '../lib/roomCode'

interface CodeInputProps {
  id?: string
  /** Canonical code so far (A–Z/0–9, no separators), at most 12 chars. */
  value: string
  onChange: (code: string) => void
  disabled?: boolean
  autoFocus?: boolean
}

const LAST = CODE_LENGTH - 1

/**
 * OTP-style code entry: one box per character with a `-` after every four
 * boxes (`XXXX-XXXX-XXXX`), like SMS verification forms.
 *
 * Behavior: typing fills and advances, backspace deletes and retreats, and a
 * paste of a whole code (with or without hyphens) distributes across boxes.
 * The parent owns the canonical 12-char string — separators are display-only.
 */
export function CodeInput({ id, value, onChange, disabled, autoFocus }: CodeInputProps) {
  const refs = useRef<Array<HTMLInputElement | null>>([])

  useEffect(() => {
    if (autoFocus) refs.current[0]?.focus()
  }, [autoFocus])

  function focusBox(index: number) {
    const el = refs.current[Math.max(0, Math.min(index, LAST))]
    if (el) {
      el.focus()
      el.select()
    }
  }

  function handleChange(index: number, raw: string) {
    const ch = sanitizeCodeChar(raw.slice(-1))
    if (ch === null) {
      // Reject stray characters by snapping the box back to its value.
      const el = refs.current[index]
      if (el) el.value = value[index] ?? ''
      return
    }
    const appending = index >= value.length
    const next = applyTyping(value, index, ch)
    onChange(next)
    focusBox(appending ? Math.min(next.length, LAST) : index + 1)
  }

  function handleKeyDown(index: number, e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Backspace') {
      e.preventDefault()
      if (index < value.length) {
        onChange(applyBackspace(value, index))
        focusBox(index) // the next character shifted into this box
      } else {
        focusBox(index - 1) // already empty — just step back
      }
    } else if (e.key === 'Delete') {
      e.preventDefault()
      if (index < value.length) {
        onChange(applyBackspace(value, index))
        focusBox(index)
      }
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault()
      focusBox(index - 1)
    } else if (e.key === 'ArrowRight') {
      e.preventDefault()
      focusBox(index + 1)
    }
  }

  function handlePaste(index: number, e: ClipboardEvent<HTMLInputElement>) {
    e.preventDefault()
    const { code, nextIndex } = applyPaste(value, e.clipboardData.getData('text'), index)
    onChange(code)
    focusBox(nextIndex)
  }

  return (
    <div
      role="group"
      aria-label={`${CODE_LENGTH}-character code`}
      className="flex items-center justify-center gap-0.5 sm:gap-1"
    >
      {Array.from({ length: CODE_LENGTH }, (_, i) => (
        <span key={i} className="contents">
          {i > 0 && i % 4 === 0 && (
            <span aria-hidden="true" className="px-0.5 text-gray-400">
              -
            </span>
          )}
          <input
            ref={(el) => {
              refs.current[i] = el
            }}
            id={i === 0 ? id : undefined}
            value={value[i] ?? ''}
            onChange={(e) => handleChange(i, e.target.value)}
            onKeyDown={(e) => handleKeyDown(i, e)}
            onPaste={(e) => handlePaste(i, e)}
            onFocus={(e) => e.target.select()}
            disabled={disabled}
            maxLength={1}
            inputMode="text"
            autoComplete="off"
            autoCapitalize="characters"
            autoCorrect="off"
            spellCheck={false}
            aria-label={`Character ${i + 1} of ${CODE_LENGTH}`}
            className="h-9 w-4 rounded-md border border-gray-300 bg-white text-center font-mono text-sm text-gray-900 caret-blue-600 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 disabled:bg-gray-100 min-[400px]:w-5 sm:h-11 sm:w-9 sm:text-base"
          />
        </span>
      ))}
    </div>
  )
}
