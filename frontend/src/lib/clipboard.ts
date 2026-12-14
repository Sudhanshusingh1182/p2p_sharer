/**
 * Copy text to the clipboard with graceful degradation.
 *
 * `navigator.clipboard.writeText` is the modern path, but it requires a
 * *focused* document in a secure context and can be denied by permission
 * policy — notably inside embedded browsers, where it rejects with
 * `NotAllowedError: Document is not focused`. The legacy
 * `document.execCommand('copy')` path only needs user activation, so it
 * covers most cases where the async API refuses.
 *
 * Returns `false` only when neither path worked — callers must surface
 * that to the user instead of failing silently.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Permission denied or unfocused document — try the legacy path.
  }
  return legacyCopy(text)
}

/** Hidden-textarea `execCommand('copy')` fallback. */
function legacyCopy(text: string): boolean {
  try {
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.setAttribute('readonly', '')
    textarea.style.position = 'fixed'
    textarea.style.top = '-9999px'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    // iOS Safari needs an explicit selection range inside the textarea.
    textarea.setSelectionRange(0, text.length)
    const ok = document.execCommand('copy')
    textarea.remove()
    return ok
  } catch {
    return false
  }
}

/** Select an element's text so the user can copy it manually (Ctrl/Cmd+C). */
export function selectElementText(element: HTMLElement): void {
  const range = document.createRange()
  range.selectNodeContents(element)
  const selection = window.getSelection()
  selection?.removeAllRanges()
  selection?.addRange(range)
}
