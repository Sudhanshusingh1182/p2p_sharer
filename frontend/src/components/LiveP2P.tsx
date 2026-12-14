import { useEffect, useRef, useState } from 'react'
import { copyText, selectElementText } from '../lib/clipboard'
import { exportKeyToFragment, importKeyFromFragment, type Bytes } from '../lib/crypto'
import { downloadFile, formatBytes, type FilePayload } from '../lib/files'
import { deriveRoomFromCode, generateCode } from '../lib/roomCode'
import { buildShareUrl, LiveSession, type ConnectionPath, type PeerStatus, type TransferUpdate } from '../lib/webrtc'
import { CodeInput } from './CodeInput'
import { QrModal } from './QrModal'

/** Matches the dead-drop cap: 25 MB fits safely in browser memory. */
const MAX_FILE_BYTES = 25 * 1024 * 1024

interface ChatMessage {
  id: number
  from: 'me' | 'peer'
  kind: 'text' | 'file'
  text?: string
  file?: FilePayload
}

/** What the session needs to run: room id + the AES key that never leaves the browser. */
interface RoomConfig {
  roomId: string
  fragment: string
  key: CryptoKey
  /** Short typeable code for joining from another device. */
  code: string
}

const STATUS_COPY: Record<PeerStatus, string> = {
  waiting: 'Waiting for the other peer…',
  connecting: 'Connecting directly…',
  connected: 'Connected — peer-to-peer',
  'peer-left': 'The other peer left',
  failed: 'Connection failed',
}

const STATUS_DOT: Record<PeerStatus, string> = {
  waiting: 'bg-amber-500',
  connecting: 'bg-blue-500',
  connected: 'bg-emerald-500',
  'peer-left': 'bg-gray-400',
  failed: 'bg-red-500',
}

const PATH_COPY: Record<ConnectionPath, string> = {
  local: 'Direct (Local Wi-Fi)',
  p2p: 'Direct (P2P)',
  relay: 'Encrypted Relay',
}

const TRANSFER_STATUS_COPY: Record<TransferUpdate['status'], string> = {
  active: '',
  delivered: 'Delivered ✓',
  complete: 'Verified ✓',
  failed: 'Failed',
}

let messageCounter = 0

const secondaryBtn =
  'rounded-md border border-gray-300 bg-white px-4 py-2 text-sm text-gray-700 hover:bg-gray-50'

function PaperclipIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="size-4" aria-hidden="true">
      <path d="M21.44 11.05 12.25 20.24a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </svg>
  )
}

/**
 * Live P2P mode: two browsers pair through the signaling server, then talk
 * and transfer files directly over an encrypted WebRTC data channel.
 *
 * - No `roomId` prop → host flow: mint a room + key, share the code or link.
 * - `roomId` prop → join flow: read the key from `window.location.hash`.
 * - Join by code: type the 12-char code → derive room id + key → same URL flow.
 */
export function LiveP2P({ roomId }: { roomId?: string }) {
  const [room, setRoom] = useState<RoomConfig | null>(null)
  const [error, setError] = useState<'missing-key' | 'bad-key' | null>(null)
  const [status, setStatus] = useState<PeerStatus>('waiting')
  const [path, setPath] = useState<ConnectionPath | null>(null)
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [transfer, setTransfer] = useState<TransferUpdate | null>(null)
  const [draft, setDraft] = useState('')
  const [sendError, setSendError] = useState<string | null>(null)
  const [showQr, setShowQr] = useState(false)
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const [codeCopied, setCodeCopied] = useState(false)
  const [codeCopyFailed, setCodeCopyFailed] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [codeDraft, setCodeDraft] = useState('')
  const [codeError, setCodeError] = useState<string | null>(null)
  const [joining, setJoining] = useState(false)
  const sessionRef = useRef<LiveSession | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const linkRef = useRef<HTMLParagraphElement>(null)

  /* Join flow: import the key from the #fragment, once per mount. */
  useEffect(() => {
    if (!roomId) return
    let cancelled = false
    ;(async () => {
      try {
        const fragment = window.location.hash
        if (fragment.length < 2) {
          if (!cancelled) setError('missing-key')
          return
        }
        const key = await importKeyFromFragment(fragment)
        if (cancelled) return
        setRoom({ roomId, fragment: fragment.slice(1), key, code: '' })
      } catch {
        if (!cancelled) setError('bad-key')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [roomId])

  /* Host flow: mint a fresh room + key on demand. */
  async function startHostSession() {
    try {
      const code = generateCode()
      const { roomId: derivedRoomId, key } = await deriveRoomFromCode(code)
      const fragment = await exportKeyToFragment(key)
      setRoom({ roomId: derivedRoomId, fragment, key, code })
    } catch {
      setError('bad-key')
    }
  }

  /* Join by code: derive room + key, then reuse the normal URL join flow. */
  async function handleJoinCode(e: React.FormEvent) {
    e.preventDefault()
    if (joining) return
    setCodeError(null)
    setJoining(true)
    try {
      const { roomId: derivedRoomId, key } = await deriveRoomFromCode(codeDraft)
      const fragment = await exportKeyToFragment(key)
      window.location.assign(`/p2p/${derivedRoomId}#${fragment}`)
    } catch (err) {
      setCodeError(err instanceof Error ? err.message : 'Could not read that code')
      setJoining(false)
    }
  }

  /* One session per room config; StrictMode's double-invoke is safe because
   * close() tears the socket down before the second start(). */
  useEffect(() => {
    if (!room) return
    const session = new LiveSession(
      room.roomId,
      room.key,
      {
        onStatus: setStatus,
        onMessage: (text) =>
          setMessages((prev) => [...prev, { id: ++messageCounter, from: 'peer', kind: 'text', text }]),
        onFile: (file) =>
          setMessages((prev) => [
            ...prev,
            { id: ++messageCounter, from: 'peer', kind: 'file', file },
          ]),
        onTransfer: setTransfer,
        onPath: setPath,
      },
    )
    sessionRef.current = session
    session.start()
    return () => {
      session.close()
      sessionRef.current = null
    }
  }, [room])

  const connected = status === 'connected'
  const transferActive = transfer?.status === 'active'
  const shareUrl = room
    ? buildShareUrl(room.roomId, room.fragment, window.location.origin)
    : null

  /* Terminal transfer states fade out so the chat stays clean. */
  useEffect(() => {
    if (!transfer || transfer.status === 'active') return
    const timer = window.setTimeout(() => setTransfer(null), 5000)
    return () => window.clearTimeout(timer)
  }, [transfer])

  function appendOwnMessage(message: Omit<ChatMessage, 'id' | 'from'>) {
    setMessages((prev) => [...prev, { id: ++messageCounter, from: 'me', ...message }])
  }

  async function sendLocal(text: string) {
    const trimmed = text.trim()
    if (!trimmed || !connected || !sessionRef.current) return
    setSendError(null)
    try {
      await sessionRef.current.sendText(trimmed)
      appendOwnMessage({ kind: 'text', text: trimmed })
    } catch {
      setSendError('Message could not be sent — the peer connection dropped.')
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    const text = draft
    setDraft('')
    await sendLocal(text)
  }

  async function sendFile(file: File) {
    if (!sessionRef.current || !connected) return
    if (file.size > MAX_FILE_BYTES) {
      setSendError(`Files must be ${MAX_FILE_BYTES / (1024 * 1024)} MB or smaller`)
      return
    }
    setSendError(null)
    try {
      const bytes = new Uint8Array(await file.arrayBuffer()) as Bytes
      const payload: FilePayload = {
        name: file.name,
        mime: file.type || 'application/octet-stream',
        bytes,
      }
      appendOwnMessage({ kind: 'file', file: payload })
      await sessionRef.current.sendFile(payload)
    } catch {
      setSendError('File could not be sent — the peer connection dropped.')
    }
  }

  function selectFile(next: File | null) {
    if (next) void sendFile(next)
  }

  /* Paste-anywhere: Ctrl+V/Cmd+V outside an input sends immediately. */
  useEffect(() => {
    if (!connected) return
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return // normal paste into the composer
      }
      const items = e.clipboardData?.items
      if (items) {
        for (const item of items) {
          if (item.kind === 'file') {
            const file = item.getAsFile()
            if (file) {
              e.preventDefault()
              void sendFile(file)
              return
            }
          }
        }
      }
      const text = e.clipboardData?.getData('text/plain')
      if (text && text.trim()) {
        e.preventDefault()
        void sendLocal(text)
      }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
    // sendFile/sendLocal read live refs and setters — only connectivity gates this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected])

  async function copyLink() {
    if (!shareUrl) return
    if (await copyText(shareUrl)) {
      setCopyFailed(false)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } else {
      // Clipboard blocked — select the link so Ctrl+C still works.
      setCopied(false)
      setCopyFailed(true)
      if (linkRef.current) selectElementText(linkRef.current)
    }
  }

  /* Clicking the code copies it — the whole point of a typeable code. */
  async function copyRoomCode(e: React.MouseEvent<HTMLElement>) {
    if (!room?.code) return
    const el = e.currentTarget // captured now: null after the await below
    if (await copyText(room.code)) {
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

  /* ------------------------------ error card ------------------------------ */
  if (error) {
    return (
      <div className="rounded-lg border border-gray-200 bg-white p-4 text-center sm:p-6">
        <p className="text-base font-semibold text-gray-900">
          {error === 'missing-key' ? 'This link is missing its key' : "Couldn't join the session"}
        </p>
        <p className="mt-2 text-sm leading-relaxed text-gray-600">
          {error === 'missing-key'
            ? 'Copy the complete link, including everything after “#”.'
            : 'The key in this link is invalid. Ask the other person to share the full link again.'}
        </p>
        <a href="/" className={`mt-5 inline-block ${secondaryBtn}`}>
          Back to P2P Drop
        </a>
      </div>
    )
  }

  /* ------------------------- host: not started yet ------------------------ */
  if (!room) {
    return (
      <div className="rounded-lg border border-gray-200 bg-white p-4 sm:p-6">
        <h2 className="text-base font-semibold text-gray-900">Start a live session</h2>
        <p className="mt-1 text-sm text-gray-600">A private room for exactly two people.</p>
        <button
          type="button"
          onClick={startHostSession}
          className="mt-4 w-full rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-700"
        >
          Create room
        </button>

        <form onSubmit={handleJoinCode} className="mt-4 border-t border-gray-200 pt-4">
          <label htmlFor="room-code" className="text-sm font-medium text-gray-900">
            Join with a code
          </label>
          <p className="mt-0.5 text-xs text-gray-500">
            Enter the 12-character code shown on the other device.
          </p>
          <div className="mt-2 space-y-2">
            <CodeInput
              id="room-code"
              value={codeDraft}
              onChange={(code) => {
                setCodeDraft(code)
                setCodeError(null)
              }}
              disabled={joining}
            />
            <button
              type="submit"
              disabled={joining}
              className="w-full rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-700 disabled:opacity-50"
            >
              {joining ? 'Joining…' : 'Join'}
            </button>
          </div>
          {codeError && (
            <p className="mt-2 text-xs text-red-600">{codeError}</p>
          )}
        </form>
      </div>
    )
  }

  /* ------------------------ waiting / share screen ------------------------ */
  if (!connected) {
    return (
      <div className="rounded-lg border border-gray-200 bg-white p-4 sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold text-gray-900">Live session</h2>
          <span className="flex items-center gap-2 rounded-md border border-gray-200 bg-gray-50 px-2.5 py-1 text-xs text-gray-600">
            <span className={`size-2 rounded-full ${STATUS_DOT[status]}`} />
            {STATUS_COPY[status]}
          </span>
        </div>

        {room.code && (
          <div className="mt-4 rounded-md border border-gray-200 bg-gray-50 p-4 text-center">
            <p className="text-xs font-medium uppercase tracking-wide text-gray-500">
              Code for your other device
            </p>
            <p
              onClick={copyRoomCode}
              title="Click to copy"
              className="mt-2 cursor-pointer select-all font-mono text-xl font-semibold tracking-[0.2em] text-gray-900 transition hover:text-blue-700 sm:text-2xl"
            >
              {room.code}
            </p>
            <p className="mt-2 text-xs text-gray-500">
              {codeCopied
                ? 'Copied!'
                : codeCopyFailed
                  ? 'Automatic copy was blocked — the code is selected; press Ctrl+C.'
                  : 'Click to copy. On the other device: Live P2P → Join with a code.'}
            </p>
          </div>
        )}

        <p className="mt-4 text-xs font-medium uppercase tracking-wide text-gray-500">
          Or share this link
        </p>
        <p
          ref={linkRef}
          onClick={() => linkRef.current && selectElementText(linkRef.current)}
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
            {copied ? 'Copied!' : copyFailed ? 'Retry copy' : 'Copy link'}
          </button>
          <button type="button" onClick={() => setShowQr(true)} className={secondaryBtn}>
            Show QR
          </button>
          {roomId ? null : (
            <a href="/" className={`${secondaryBtn} text-center`}>
              Cancel
            </a>
          )}
        </div>

        {copyFailed && (
          <p className="mt-2 text-xs text-amber-700">
            Automatic copy was blocked — the link is selected; press Ctrl+C.
          </p>
        )}

        {(status === 'peer-left' || status === 'failed') && (
          <p className="mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
            {status === 'peer-left'
              ? 'Your peer disconnected. Send the code or link again — a new peer can join this room.'
              : 'The direct connection could not be established. Check your network and try a new room.'}
          </p>
        )}

        {showQr && shareUrl && <QrModal url={shareUrl} onClose={() => setShowQr(false)} />}
      </div>
    )
  }

  /* ------------------------------ chat view ------------------------------ */
  const transferPercent =
    transfer && transfer.total > 0
      ? Math.min(100, Math.round((transfer.done / transfer.total) * 100))
      : transfer
        ? 100
        : 0

  return (
    <div className="flex h-[26rem] flex-col rounded-lg border border-gray-200 bg-white p-4 sm:h-[34rem] sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-gray-900">Live chat</h2>
        {path && (
          <span
            title="Connection type from WebRTC stats"
            className={`rounded-md border px-2.5 py-1 text-xs ${
              path === 'relay'
                ? 'border-blue-200 bg-blue-50 text-blue-700'
                : 'border-gray-200 bg-gray-50 text-gray-600'
            }`}
          >
            {PATH_COPY[path]}
          </span>
        )}
      </div>

      <div
        onDragOver={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault()
          setDragging(false)
          const file = e.dataTransfer.files[0]
          if (file) void sendFile(file)
        }}
        data-testid="chat-dropzone"
        className={`mt-3 flex-1 space-y-3 overflow-y-auto rounded-md border p-3 transition ${
          dragging ? 'border-blue-500 bg-blue-50' : 'border-gray-200 bg-gray-50'
        }`}
      >
        {messages.length === 0 && (
          <p className="pt-2 text-center text-sm text-gray-500">
            Connected — send a message or drop a file here.
            <span className="mt-1 block text-xs text-gray-400">Tip: paste anywhere to send.</span>
          </p>
        )}
        {messages.map((m) => (
          <div key={m.id} className={`flex ${m.from === 'me' ? 'justify-end' : 'justify-start'}`}>
            {m.kind === 'file' && m.file ? (
              <div className="max-w-[85%] rounded-md border border-gray-200 bg-white px-3 py-2.5">
                <p className="truncate text-sm text-gray-800">{m.file.name}</p>
                <p className="mt-0.5 text-xs text-gray-500">
                  {formatBytes(m.file.bytes.length)} · {m.file.mime}
                </p>
                <button
                  type="button"
                  onClick={() => downloadFile(m.file!)}
                  className={`mt-2 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                    m.from === 'me'
                      ? 'bg-blue-600 text-white hover:bg-blue-700'
                      : 'border border-gray-300 bg-white text-gray-700 hover:bg-gray-50'
                  }`}
                >
                  Download
                </button>
              </div>
            ) : (
              <p
                className={`max-w-[85%] whitespace-pre-wrap break-words rounded-md px-3 py-2 text-sm ${
                  m.from === 'me'
                    ? 'bg-blue-600 text-white'
                    : 'border border-gray-200 bg-white text-gray-800'
                }`}
              >
                {m.text}
              </p>
            )}
          </div>
        ))}
      </div>

      {transfer && (
        <div className="mt-3 rounded-md border border-gray-200 bg-gray-50 px-3 py-2">
          <div className="flex items-center justify-between gap-3 text-xs">
            <span className="truncate text-gray-700">
              {transfer.direction === 'send' ? 'Sending' : 'Receiving'} {transfer.name}
            </span>
            <span
              className={
                transfer.status === 'failed'
                  ? 'text-red-600'
                  : transfer.status === 'active'
                    ? 'text-gray-500'
                    : 'text-emerald-600'
              }
            >
              {transfer.status === 'active'
                ? `${transfer.done}/${transfer.total} chunks`
                : TRANSFER_STATUS_COPY[transfer.status]}
            </span>
          </div>
          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-gray-200">
            <div
              className={`h-full rounded-full transition-all ${
                transfer.status === 'failed' ? 'bg-red-500' : 'bg-blue-500'
              }`}
              style={{ width: `${transferPercent}%` }}
            />
          </div>
        </div>
      )}

      {sendError && (
        <p className="mt-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
          {sendError}
        </p>
      )}

      <form onSubmit={handleSubmit} className="mt-3 flex gap-2">
        <input
          ref={fileInputRef}
          type="file"
          className="hidden"
          onChange={(e) => {
            selectFile(e.target.files?.[0] ?? null)
            e.target.value = '' // allow re-selecting the same file
          }}
        />
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={transferActive}
          title={transferActive ? 'Wait for the current transfer' : 'Send a file (or drag it in / paste)'}
          aria-label="Send a file"
          className="rounded-md border border-gray-300 bg-white px-3 py-2 text-gray-600 transition hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <PaperclipIcon />
        </button>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Type a message…"
          className="min-w-0 flex-1 rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-900 placeholder:text-gray-400 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
        />
        <button
          type="submit"
          disabled={!draft.trim()}
          className="rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          Send
        </button>
      </form>
    </div>
  )
}
