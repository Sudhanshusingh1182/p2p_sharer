import { useEffect, useRef, useState } from 'react'
import { createDrop, DropNotFoundError, fetchDropOnce, RateLimitError, StorageFullError } from '../lib/api'
import { copyText, selectElementText } from '../lib/clipboard'
import { exportKeyToFragment, generateKey, importKeyFromFragment } from '../lib/crypto'
import { packDrop, unpackDrop, type DropContent } from '../lib/dropFormat'
import { downloadFile, formatBytes } from '../lib/files'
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
  const [burn, setBurn] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [shareUrl, setShareUrl] = useState<string | null>(null)
  const [showQr, setShowQr] = useState(false)
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const [dragging, setDragging] = useState(false)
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
    setText('')
    setError(null)
  }

  function handleTextChange(value: string) {
    setText(value)
    if (file) setFile(null)
    setError(null)
  }

  async function handleCreate() {
    if (!hasContent || busy) return
    setBusy(true)
    setError(null)
    try {
      const content: DropContent = file
        ? {
            kind: 'file',
            name: file.name,
            mime: file.type || 'application/octet-stream',
            bytes: new Uint8Array(await file.arrayBuffer()),
          }
        : { kind: 'text', text }

      // Fresh key per drop; only the URL fragment carries it to the receiver.
      const key = await generateKey()
      const fragment = await exportKeyToFragment(key)
      const ciphertext = await packDrop(key, content)
      const { dropId } = await createDrop({ ciphertext, ttlSeconds, burnAfterRead: burn })

      setShareUrl(`${window.location.origin}/d/${dropId}#${fragment}`)
      setShowQr(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong while creating the drop')
    } finally {
      setBusy(false)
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
    setShowQr(false)
    setText('')
    setFile(null)
    setBurn(false)
    setError(null)
    setCopyState('idle')
  }

  return (
    <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6">
      {shareUrl ? (
        <>
          <h2 className="text-lg font-semibold text-slate-100">Drop created</h2>
          <p className="mt-1 text-sm text-slate-400">
            Send this link to your recipient. It works once (if burn-after-read is on) and expires
            on its own.
          </p>
          <p
            ref={shareUrlRef}
            onClick={() => shareUrlRef.current && selectElementText(shareUrlRef.current)}
            title="Click to select"
            className="mt-4 cursor-pointer break-all rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs leading-relaxed text-slate-300"
          >
            {shareUrl}
          </p>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              onClick={copyLink}
              className="flex-1 rounded-lg bg-violet-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-violet-500"
            >
              {copyState === 'copied' ? 'Copied!' : copyState === 'failed' ? 'Retry copy' : 'Copy link'}
            </button>
            <button
              type="button"
              onClick={() => setShowQr(true)}
              className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-200 transition hover:bg-slate-800"
            >
              Show QR
            </button>
            <button
              type="button"
              onClick={reset}
              className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-200 transition hover:bg-slate-800"
            >
              New drop
            </button>
          </div>
        </>
      ) : (
        <>
          <h2 className="text-lg font-semibold text-slate-100">Create a dead drop</h2>
          <p className="mt-1 text-sm text-slate-400">
            Encrypted in your browser — the server only ever stores opaque ciphertext.
          </p>

          <textarea
            value={text}
            onChange={(e) => handleTextChange(e.target.value)}
            placeholder="Type a message to drop…"
            rows={5}
            className="mt-4 w-full resize-y rounded-xl border border-slate-800 bg-slate-950 p-3 text-sm text-slate-100 placeholder:text-slate-600 focus:border-violet-500 focus:outline-none"
          />

          {file ? (
            <div className="mt-3 flex items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950 px-4 py-3">
              <div className="min-w-0">
                <p className="truncate text-sm text-slate-200">{file.name}</p>
                <p className="text-xs text-slate-500">{formatBytes(file.size)}</p>
              </div>
              <button
                type="button"
                onClick={() => setFile(null)}
                className="shrink-0 text-xs text-slate-400 hover:text-slate-200"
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
              className={`mt-3 cursor-pointer rounded-xl border-2 border-dashed px-4 py-6 text-center text-sm transition ${
                dragging
                  ? 'border-violet-500 bg-violet-500/10 text-violet-300'
                  : 'border-slate-700 text-slate-500 hover:border-slate-600 hover:text-slate-400'
              }`}
            >
              Drop a file here or click to browse
              <span className="mt-1 block text-xs text-slate-600">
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

          <div className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-3">
            <label className="flex items-center gap-2 text-sm text-slate-300">
              Expires after
              <select
                value={ttlSeconds}
                onChange={(e) => setTtlSeconds(Number(e.target.value))}
                className="rounded-lg border border-slate-800 bg-slate-950 px-2 py-1.5 text-sm text-slate-200 focus:border-violet-500 focus:outline-none"
              >
                {TTL_OPTIONS.map((option) => (
                  <option key={option.seconds} value={option.seconds}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-300">
              <input
                type="checkbox"
                checked={burn}
                onChange={(e) => setBurn(e.target.checked)}
                className="size-4 accent-violet-600"
              />
              Burn after reading
            </label>
          </div>

          {error && (
            <p className="mt-3 rounded-lg border border-rose-800 bg-rose-950/50 px-3 py-2 text-sm text-rose-300">
              {error}
            </p>
          )}

          <button
            type="button"
            onClick={handleCreate}
            disabled={!hasContent || busy}
            className="mt-4 w-full rounded-lg bg-violet-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {busy ? 'Encrypting…' : 'Create drop'}
          </button>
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
    body: "The #fragment part of the URL was stripped — make sure you copied the complete link, including everything after '#'.",
  },
  'not-found': {
    title: 'Drop not found',
    body: 'It may have expired, already been read, or been burned after reading.',
  },
  'bad-key': {
    title: "Couldn't decrypt this drop",
    body: 'The key in this link is wrong, or the drop was corrupted in transit.',
  },
  'rate-limited': {
    title: 'Too many attempts',
    body: 'The server is limiting requests from this network. Wait a minute and refresh.',
  },
  'storage-full': {
    title: 'Server is temporarily full',
    body: 'The drop service cannot accept more right now. Try again in a few minutes.',
  },
  unknown: {
    title: 'Something went wrong',
    body: 'The drop service could not be reached. Please try again.',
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
    if (content?.kind !== 'text') return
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
    <main className="flex min-h-screen justify-center bg-slate-950 p-6 text-slate-100">
      <div className="w-full max-w-xl">
        <a href="/" className="text-sm text-slate-500 hover:text-slate-300">
          ← P2P Drop
        </a>

        <div className="mt-4 rounded-2xl border border-slate-800 bg-slate-900 p-6">
          {status === 'loading' && (
            <div className="flex flex-col items-center gap-3 py-10 text-sm text-slate-400">
              <div className="size-8 animate-spin rounded-full border-2 border-slate-700 border-t-violet-500" />
              Fetching and decrypting drop…
            </div>
          )}

          {status === 'error' && (
            <div className="py-6 text-center">
              <p className="text-lg font-semibold text-slate-100">
                {ERROR_COPY[errorKind].title}
              </p>
              <p className="mt-2 text-sm leading-relaxed text-slate-400">
                {ERROR_COPY[errorKind].body}
              </p>
              <a
                href="/"
                className="mt-5 inline-block rounded-lg border border-slate-700 px-4 py-2 text-sm text-slate-200 transition hover:bg-slate-800"
              >
                Create a new drop
              </a>
            </div>
          )}

          {status === 'ready' && content && (
            <>
              <div className="flex items-start justify-between gap-3">
                <h1 className="text-lg font-semibold text-slate-100">
                  {content.kind === 'text' ? 'Message' : 'File'}
                </h1>
                {burned && (
                  <span className="rounded-full border border-amber-700 bg-amber-950/60 px-3 py-1 text-xs text-amber-400">
                    Burned after reading
                  </span>
                )}
              </div>

              {burned && (
                <p className="mt-3 rounded-lg border border-amber-800 bg-amber-950/40 px-3 py-2 text-xs leading-relaxed text-amber-300">
                  This drop was destroyed the moment it was fetched — it can never be opened again.
                </p>
              )}

              {content.kind === 'text' ? (
                <>
                  <pre
                    ref={textRef}
                    className="mt-4 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-slate-800 bg-slate-950 p-4 text-sm leading-relaxed text-slate-200"
                  >
                    {content.text}
                  </pre>
                  <button
                    type="button"
                    onClick={handleCopyText}
                    className="mt-3 w-full rounded-lg bg-violet-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-violet-500"
                  >
                    {copyState === 'copied' ? 'Copied!' : copyState === 'failed' ? 'Retry copy' : 'Copy text'}
                  </button>
                  {copyState === 'failed' && (
                    <p className="mt-2 text-xs leading-relaxed text-amber-400">
                      Automatic copy was blocked — the message is selected; press Ctrl+C to copy it.
                    </p>
                  )}
                </>
              ) : (
                <div className="mt-4 rounded-xl border border-slate-800 bg-slate-950 p-4">
                  <p className="truncate text-sm text-slate-200">{content.name}</p>
                  <p className="mt-1 text-xs text-slate-500">
                    {formatBytes(content.bytes.length)} · {content.mime}
                  </p>
                  <button
                    type="button"
                    onClick={() => downloadFile(content)}
                    className="mt-4 w-full rounded-lg bg-violet-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-violet-500"
                  >
                    Download
                  </button>
                </div>
              )}
            </>
          )}
        </div>

        <p className="mt-4 text-center text-xs text-slate-600">
          Decrypted locally with the key from this link — the server never saw it.
        </p>
      </div>
    </main>
  )
}
