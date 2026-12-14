import { useEffect, useRef, useState } from 'react'
import { createDrop, DropNotFoundError, fetchDropOnce, RateLimitError, StorageFullError } from '../lib/api'
import { copyText, selectElementText } from '../lib/clipboard'
import { exportKeyToFragment, importKeyFromFragment } from '../lib/crypto'
import { deriveDropFromCode, generateDropCode } from '../lib/dropCode'
import { packDrop, unpackDrop, type DropContent } from '../lib/dropFormat'
import { downloadFile, formatBytes } from '../lib/files'
import { CodeInput } from './CodeInput'
import { QrModal } from './QrModal'

/** Matches the backend's multipart max-file-size. */
const MAX_FILE_BYTES = 25 * 1024 * 1024

const TTL_OPTIONS = [
  { label: '10 minutes', seconds: 600 },
  { label: '30 minutes', seconds: 1800 },
  { label: '1 hour', seconds: 3600 },
] as const

/* ------------------------------------------------------------------ */
/* Creator: encrypt locally → upload ciphertext → share #fragment URL  */
/* ------------------------------------------------------------------ */

export function DeadDropCreator() {
  const [text, setText] = useState('')
  const [file, setFile] = useState<File | null>(null)
  const [ttlSeconds, setTtlSeconds] = useState(600)
  const [burn, setBurn] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [shareUrl, setShareUrl] = useState<string | null>(null)
  const [dropCode, setDropCode] = useState<string | null>(null)
  const [showQr, setShowQr] = useState(false)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [dragging, setDragging] = useState(false)
  const [openCode, setOpenCode] = useState('')
  const [openCodeError, setOpenCodeError] = useState<string | null>(null)
  const [opening, setOpening] = useState(false)
  const [codeCopied, setCodeCopied] = useState(false)
  const [codeCopyFailed, setCodeCopyFailed] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const shareUrlRef = useRef<HTMLParagraphElement>(null)

  const hasContent = file !== null || text.trim().length > 0

  function selectFile(next: File | null) {
    if (!next) return
    if (next.size > MAX_FILE_BYTES) {
      setError(`Files must be ${MAX_FILE_BYTES / (1024 * 1024)} MB or smaller`)
      return
    }
    setFile(next)
    setError(null)
  }

  function handleTextChange(value: string) {
    setText(value)
    setError(null)
  }

  async function handleCreate() {
    if (!hasContent || busy) return
    setBusy(true)
    setError(null)
    try {
      const fileBytes = file ? new Uint8Array(await file.arrayBuffer()) : null
      // Text and file can travel together; each alone stays a single-kind drop.
      const content: DropContent =
        file && fileBytes && text.trim().length > 0
          ? {
              kind: 'bundle',
              text,
              name: file.name,
              mime: file.type || 'application/octet-stream',
              bytes: fileBytes,
            }
          : file && fileBytes
            ? {
                kind: 'file',
                name: file.name,
                mime: file.type || 'application/octet-stream',
                bytes: fileBytes,
              }
            : { kind: 'text', text }

      // The code carries both the drop id and the key: the receiver can open
      // this drop by typing 12 characters instead of transferring the link.
      let created: { dropId: string; fragment: string; code: string } | null = null
      let lastError: unknown = null
      for (let attempt = 0; attempt < 3 && !created; attempt++) {
        const code = generateDropCode()
        const { dropId, key } = await deriveDropFromCode(code)
        const fragment = await exportKeyToFragment(key)
        const ciphertext = await packDrop(key, content)
        try {
          const stored = await createDrop({ ciphertext, ttlSeconds, burnAfterRead: burn, dropId })
          created = { dropId: stored.dropId, fragment, code }
        } catch (e) {
          lastError = e
          // Only an id collision (HTTP 409) is worth a fresh code; anything
          // else (rate limit, storage full) must surface immediately.
          if (!(e instanceof Error && e.message.includes('409'))) throw e
        }
      }
      if (!created) {
        throw lastError instanceof Error ? lastError : new Error('Could not create the drop')
      }

      setDropCode(created.code)
      setShareUrl(`${window.location.origin}/d/${created.dropId}#${created.fragment}`)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong while creating the drop')
    } finally {
      setBusy(false)
    }
  }

  /* Open someone else's drop by typing the code they gave you. */
  async function handleOpenCode(e: React.FormEvent) {
    e.preventDefault()
    if (opening) return
    setOpenCodeError(null)
    setOpening(true)
    try {
      const { dropId, key } = await deriveDropFromCode(openCode)
      const fragment = await exportKeyToFragment(key)
      window.location.assign(`/d/${dropId}#${fragment}`)
    } catch (err) {
      setOpenCodeError(err instanceof Error ? err.message : 'Could not read that code')
      setOpening(false)
    }
  }

  /* Clicking the code copies it — the whole point of a typeable code. */
  async function copyCode(e: React.MouseEvent<HTMLElement>) {
    if (!dropCode) return
    const el = e.currentTarget // captured now: null after the await below
    if (await copyText(dropCode)) {
      setCodeCopyFailed(false)
      setCodeCopied(true)
      window.setTimeout(() => setCodeCopied(false), 2000)
    } else {
      // Clipboard blocked — select the code so Ctrl+C still works.
      setCodeCopied(false)
      setCodeCopyFailed(true)
      selectElementText(el)
    }
  }

  async function copyLink() {
    if (!shareUrl) return
    if (await copyText(shareUrl)) {
      setCopyState('copied')
      window.setTimeout(() => setCopyState('idle'), 2000)
    } else {
      // Both clipboard paths blocked — select the link for a manual Ctrl+C.
      setCopyState('failed')
      if (shareUrlRef.current) selectElementText(shareUrlRef.current)
    }
  }

  function reset() {
    setShareUrl(null)
    setDropCode(null)
    setShowQr(false)
    setText('')
    setFile(null)
    setBurn(true)
    setError(null)
    setCopyState('idle')
    setCodeCopied(false)
    setCodeCopyFailed(false)
  }

  const secondaryBtn =
    'rounded-md border border-gray-300 bg-white px-4 py-2 text-sm text-gray-700 hover:bg-gray-50'

  return (
    <div className="rounded-lg border border-gray-200 bg-white p-4 sm:p-6">
      {shareUrl ? (
        <>
          <h2 className="text-base font-semibold text-gray-900">Drop created</h2>

          {dropCode && (
            <div className="mt-3 rounded-md border border-gray-200 bg-gray-50 p-4 text-center">
              <p className="text-xs font-medium uppercase tracking-wide text-gray-500">
                Code for your other device
              </p>
              <p
                onClick={copyCode}
                title="Click to copy"
                className="mt-2 cursor-pointer select-all font-mono text-xl font-semibold tracking-[0.2em] text-gray-900 transition hover:text-blue-700"
              >
                {dropCode}
              </p>
              <p className="mt-2 text-xs text-gray-500">
                {codeCopied
                  ? 'Copied!'
                  : codeCopyFailed
                    ? 'Automatic copy was blocked — the code is selected; press Ctrl+C.'
                    : 'Click to copy. On the other device: enter it under “Open with a code”.'}
              </p>
            </div>
          )}

          <p className="mt-4 text-xs font-medium uppercase tracking-wide text-gray-500">
            Or share this link
          </p>
          <p
            ref={shareUrlRef}
            onClick={() => shareUrlRef.current && selectElementText(shareUrlRef.current)}
            title="Click to select"
            className="mt-1.5 cursor-pointer break-all rounded-md border border-gray-200 bg-gray-50 p-3 font-mono text-xs leading-relaxed text-gray-700"
          >
            {shareUrl}
          </p>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row">
            <button
              type="button"
              onClick={copyLink}
              className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-700 sm:flex-1"
            >
              {copyState === 'copied' ? 'Copied!' : copyState === 'failed' ? 'Retry copy' : 'Copy link'}
            </button>
            <button type="button" onClick={() => setShowQr(true)} className={secondaryBtn}>
              Show QR
            </button>
            <button type="button" onClick={reset} className={secondaryBtn}>
              New drop
            </button>
          </div>
          {copyState === 'failed' && (
            <p className="mt-2 text-xs text-amber-700">
              Automatic copy was blocked — the link is selected; press Ctrl+C.
            </p>
          )}
        </>
      ) : (
        <>
          <h2 className="text-base font-semibold text-gray-900">Create a dead drop</h2>

          <textarea
            value={text}
            onChange={(e) => handleTextChange(e.target.value)}
            placeholder="Type a message to drop…"
            rows={5}
            className="mt-3 w-full resize-y rounded-md border border-gray-300 bg-white p-3 text-sm text-gray-900 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
          />

          {file ? (
            <div className="mt-3 flex items-center justify-between gap-3 rounded-md border border-gray-200 bg-gray-50 px-4 py-3">
              <div className="min-w-0">
                <p className="truncate text-sm text-gray-800">{file.name}</p>
                <p className="text-xs text-gray-500">{formatBytes(file.size)}</p>
              </div>
              <button
                type="button"
                onClick={() => setFile(null)}
                className="shrink-0 text-xs text-gray-500 hover:text-gray-900"
              >
                Remove
              </button>
            </div>
          ) : (
            <div
              onClick={() => fileInputRef.current?.click()}
              onDragOver={(e) => {
                e.preventDefault()
                setDragging(true)
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault()
                setDragging(false)
                selectFile(e.dataTransfer.files[0] ?? null)
              }}
              className={`mt-3 cursor-pointer rounded-md border border-dashed px-4 py-6 text-center text-sm transition ${
                dragging
                  ? 'border-blue-500 bg-blue-50 text-blue-700'
                  : 'border-gray-300 text-gray-500 hover:border-gray-400 hover:text-gray-700'
              }`}
            >
              Drop a file here or click to browse
              <span className="mt-1 block text-xs text-gray-400">
                Up to {MAX_FILE_BYTES / (1024 * 1024)} MB
              </span>
            </div>
          )}
          <input
            ref={fileInputRef}
            type="file"
            className="hidden"
            onChange={(e) => selectFile(e.target.files?.[0] ?? null)}
          />

          <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-3 text-sm text-gray-700">
            <label className="flex items-center gap-2">
              Expires after
              <select
                value={ttlSeconds}
                onChange={(e) => setTtlSeconds(Number(e.target.value))}
                className="rounded-md border border-gray-300 bg-white px-2 py-1.5 text-sm text-gray-900 focus:border-blue-500 focus:outline-none"
              >
                {TTL_OPTIONS.map((option) => (
                  <option key={option.seconds} value={option.seconds}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={burn}
                onChange={(e) => setBurn(e.target.checked)}
                className="size-4 accent-blue-600"
              />
              Burn after reading
            </label>
          </div>

          {error && (
            <p className="mt-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {error}
            </p>
          )}

          <button
            type="button"
            onClick={handleCreate}
            disabled={!hasContent || busy}
            className="mt-4 w-full rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? 'Encrypting…' : 'Create drop'}
          </button>

          <form onSubmit={handleOpenCode} className="mt-4 border-t border-gray-200 pt-4">
            <label htmlFor="drop-code" className="text-sm font-medium text-gray-900">
              Open with a code
            </label>
            <p className="mt-0.5 text-xs text-gray-500">
              Enter the 12-character code from the other device.
            </p>
            <div className="mt-2 space-y-2">
              <CodeInput
                id="drop-code"
                value={openCode}
                onChange={(code) => {
                  setOpenCode(code)
                  setOpenCodeError(null)
                }}
                disabled={opening}
              />
              <button
                type="submit"
                disabled={opening}
                className="w-full rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-700 disabled:opacity-50"
              >
                {opening ? 'Opening…' : 'Open'}
              </button>
            </div>
            {openCodeError && <p className="mt-2 text-xs text-red-600">{openCodeError}</p>}
          </form>
        </>
      )}

      {showQr && shareUrl && <QrModal url={shareUrl} onClose={() => setShowQr(false)} />}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Receiver: fetch ciphertext → decrypt with #fragment key → render    */
/* ------------------------------------------------------------------ */

type ReceiverError =
  | 'missing-key'
  | 'not-found'
  | 'bad-key'
  | 'rate-limited'
  | 'storage-full'
  | 'unknown'

const ERROR_COPY: Record<ReceiverError, { title: string; body: string }> = {
  'missing-key': {
    title: 'This link is missing its key',
    body: 'Copy the complete link, including everything after “#”.',
  },
  'not-found': {
    title: 'Drop not found',
    body: 'It may have expired or is no longer available.',
  },
  'bad-key': {
    title: "Couldn't decrypt this drop",
    body: 'The key in this link is wrong, or the drop was corrupted in transit.',
  },
  'rate-limited': {
    title: 'Too many attempts',
    body: 'Wait a minute and refresh.',
  },
  'storage-full': {
    title: 'Server is temporarily full',
    body: 'Try again in a few minutes.',
  },
  unknown: {
    title: 'Something went wrong',
    body: 'Please try again.',
  },
}

export function DeadDropReceiver({ dropId }: { dropId: string }) {
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [content, setContent] = useState<DropContent | null>(null)
  const [burned, setBurned] = useState(false)
  const [errorKind, setErrorKind] = useState<ReceiverError>('unknown')
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const textRef = useRef<HTMLPreElement>(null)

  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const fragment = window.location.hash
        if (fragment.length < 2) {
          if (!cancelled) {
            setErrorKind('missing-key')
            setStatus('error')
          }
          return
        }

        const key = await importKeyFromFragment(fragment)
        // One shared fetch per drop per page: a burn drop must survive
        // StrictMode's double effect (and any re-render) as a single read.
        const { ciphertext, burnAfterRead } = await fetchDropOnce(dropId)
        if (cancelled) return
        setBurned(burnAfterRead)

        const unpacked = await unpackDrop(key, ciphertext)
        if (cancelled) return
        setContent(unpacked)
        setStatus('ready')
      } catch (e) {
        if (cancelled) return
        if (e instanceof DropNotFoundError) {
          setErrorKind('not-found')
        } else if (e instanceof RateLimitError) {
          setErrorKind('rate-limited')
        } else if (e instanceof StorageFullError) {
          setErrorKind('storage-full')
        } else if (e instanceof Error && e.name === 'OperationError') {
          setErrorKind('bad-key')
        } else if (e instanceof Error && e.message.startsWith('Invalid key fragment')) {
          setErrorKind('bad-key')
        } else {
          setErrorKind('unknown')
        }
        setStatus('error')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [dropId])

  async function handleCopyText() {
    if (!content || (content.kind !== 'text' && content.kind !== 'bundle')) return
    if (await copyText(content.text)) {
      setCopyState('copied')
      window.setTimeout(() => setCopyState('idle'), 2000)
    } else {
      // Clipboard blocked — select the message so Ctrl+C still works.
      setCopyState('failed')
      if (textRef.current) selectElementText(textRef.current)
    }
  }

  return (
    <main className="flex min-h-screen justify-center bg-gray-50 p-4 sm:p-6">
      <div className="w-full max-w-xl">
        <a href="/" className="text-sm text-gray-500 hover:text-gray-900">
          ← P2P Drop
        </a>

        <div className="mt-4 rounded-lg border border-gray-200 bg-white p-4 sm:p-6">
          {status === 'loading' && (
            <div className="flex flex-col items-center gap-3 py-10 text-sm text-gray-500">
              <div className="size-6 animate-spin rounded-full border-2 border-gray-300 border-t-blue-600" />
              Opening drop…
            </div>
          )}

          {status === 'error' && (
            <div className="py-6 text-center">
              <p className="text-base font-semibold text-gray-900">{ERROR_COPY[errorKind].title}</p>
              <p className="mt-2 text-sm leading-relaxed text-gray-600">
                {ERROR_COPY[errorKind].body}
              </p>
              <a
                href="/"
                className="mt-5 inline-block rounded-md border border-gray-300 bg-white px-4 py-2 text-sm text-gray-700 hover:bg-gray-50"
              >
                Create a new drop
              </a>
            </div>
          )}

          {status === 'ready' && content && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h1 className="text-base font-semibold text-gray-900">
                  {content.kind === 'text'
                    ? 'Message'
                    : content.kind === 'file'
                      ? 'File'
                      : 'Message + file'}
                </h1>
                {burned && (
                  <span className="rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-xs text-amber-700">
                    One-time drop
                  </span>
                )}
              </div>

              {burned && (
                <p className="mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
                  This is a one-time drop — it&apos;s gone once you close this page.
                </p>
              )}

              {(content.kind === 'text' || content.kind === 'bundle') && (
                <>
                  <pre
                    ref={textRef}
                    className="mt-4 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md border border-gray-200 bg-gray-50 p-4 text-sm leading-relaxed text-gray-800"
                  >
                    {content.text}
                  </pre>
                  <button
                    type="button"
                    onClick={handleCopyText}
                    className="mt-3 w-full rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-700"
                  >
                    {copyState === 'copied' ? 'Copied!' : copyState === 'failed' ? 'Retry copy' : 'Copy text'}
                  </button>
                  {copyState === 'failed' && (
                    <p className="mt-2 text-xs text-amber-700">
                      Automatic copy was blocked — the message is selected; press Ctrl+C.
                    </p>
                  )}
                </>
              )}

              {(content.kind === 'file' || content.kind === 'bundle') && (
                <div className={`${content.kind === 'bundle' ? 'mt-3' : 'mt-4'} rounded-md border border-gray-200 bg-gray-50 p-4`}>
                  <p className="truncate text-sm text-gray-800">{content.name}</p>
                  <p className="mt-1 text-xs text-gray-500">
                    {formatBytes(content.bytes.length)} · {content.mime}
                  </p>
                  <button
                    type="button"
                    onClick={() => downloadFile(content)}
                    className="mt-4 w-full rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-700"
                  >
                    Download
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </main>
  )
}
