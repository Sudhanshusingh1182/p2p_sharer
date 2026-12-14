// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyText, selectElementText } from './clipboard'

type MutableNavigator = { clipboard?: { writeText(text: string): Promise<void> } }

function setClipboard(value: MutableNavigator['clipboard']): void {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true })
}

let execCommandCalls: string[] | null = null

afterEach(() => {
  setClipboard(undefined)
  execCommandCalls = null
  // Restore/remove the execCommand stub.
  delete (document as { execCommand?: unknown }).execCommand
})

describe('copyText', () => {
  it('uses the async Clipboard API when it works', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    setClipboard({ writeText })

    await expect(copyText('hello')).resolves.toBe(true)
    expect(writeText).toHaveBeenCalledWith('hello')
    expect(execCommandCalls).toBeNull() // no fallback needed
  })

  it('falls back to execCommand when the async API rejects (unfocused document)', async () => {
    setClipboard({
      writeText: () => Promise.reject(new DOMException('Document is not focused', 'NotAllowedError')),
    })
    execCommandCalls = []
    document.execCommand = (command: string) => {
      execCommandCalls!.push(command)
      return true
    }

    await expect(copyText('fallback text')).resolves.toBe(true)
    expect(execCommandCalls).toEqual(['copy'])
  })

  it('falls back to execCommand when the async API does not exist', async () => {
    setClipboard(undefined)
    execCommandCalls = []
    document.execCommand = (command: string) => {
      execCommandCalls!.push(command)
      return true
    }

    await expect(copyText('legacy only')).resolves.toBe(true)
    expect(execCommandCalls).toEqual(['copy'])
  })

  it('returns false (never throws) when every path fails', async () => {
    setClipboard({ writeText: () => Promise.reject(new Error('denied')) })
    document.execCommand = () => {
      throw new Error('not supported')
    }

    await expect(copyText('doomed')).resolves.toBe(false)
  })

  it('returns false when execCommand reports failure', async () => {
    setClipboard(undefined)
    document.execCommand = () => false

    await expect(copyText('nope')).resolves.toBe(false)
  })

  it('removes its temporary textarea after copying', async () => {
    setClipboard(undefined)
    document.execCommand = () => true
    const before = document.querySelectorAll('textarea').length

    await copyText('cleanup check')

    expect(document.querySelectorAll('textarea').length).toBe(before)
  })
})

describe('selectElementText', () => {
  it('selects the element contents for a manual Ctrl+C', () => {
    const el = document.createElement('p')
    el.textContent = 'select me'
    document.body.appendChild(el)

    selectElementText(el)

    const selection = window.getSelection()
    expect(selection?.toString()).toBe('select me')
    el.remove()
  })
})
