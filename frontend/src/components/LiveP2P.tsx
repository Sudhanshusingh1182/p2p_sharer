import { useEffect, useRef, useState } from 'react'
import { copyText, selectElementText } from '../lib/clipboard'
import { exportKeyToFragment, generateKey, importKeyFromFragment, type Bytes } from '../lib/crypto'
import { downloadFile, formatBytes, type FilePayload } from '../lib/files'
import { buildShareUrl, generateRoomId, LiveSession, type ConnectionPath, type PeerStatus, type TransferUpdate } from '../lib/webrtc'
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
}

const STATUS_COPY: Record<PeerStatus, string> = {
  waiting: 'Waiting for the other peer…',
  connecting: 'Connecting directly…',
  connected: 'Connected — peer-to-peer',
  'peer-left': 'The other peer left',
  failed: 'Connection failed',
}

const STATUS_DOT: Record<PeerStatus, string> = {
  waiting: 'bg-amber-400',
  connecting: 'bg-sky-400',
  connected: 'bg-emerald-400',
  'peer-left': 'bg-slate-500',
  failed: 'bg-rose-500',
}

const PATH_COPY: Record<ConnectionPath, string> = {
  local: 'Direct (Local Wi-Fi)',
  p2p: 'Direct (P2P)',
  relay: 'Encrypted Relay (TURN)',
}

const TRANSFER_STATUS_COPY: Record<TransferUpdate['status'], string> = {
  active: '',
  delivered: 'Delivered ✓',
  complete: 'Verified ✓',
  failed: 'Failed',
}

let messageCounter = 0

function PaperclipIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="size-4" aria-hidden="true">
      <path d="M21.44 11.05 12.25 20.24a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
    </svg>
  )
}

/**
 * Live P2P mode (Milestones 3 + 4): two browsers pair through the signaling
 * server, then talk and transfer files directly over an encrypted WebRTC
 * data channel.
 *
 * - No `roomId` prop → host flow: mint a room + key, share `/p2p/{id}#{key}`.
 * - `roomId` prop → join flow: read the key from `window.location.hash`
 *   (browsers never send the fragment to any server) and connect.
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
  const [dragging, setDragging] = useState(false)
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
        setRoom({ roomId, fragment: fragment.slice(1), key })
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
      const key = await generateKey()
      const fragment = await exportKeyToFragment(key)
      setRoom({ roomId: generateRoomId(), fragment, key })
    } catch {
      setError('bad-key')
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

  /* ------------------------------ error card ------------------------------ */
  if (error) {
    return (
      <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6 text-center">
        <p className="text-lg font-semibold text-slate-100">
          {error === 'missing-key' ? 'This link is missing its key' : "Couldn't join the session"}
        </p>
        <p className="mt-2 text-sm leading-relaxed text-slate-400">
          {error === 'missing-key'
            ? "The #fragment part of the URL was stripped — copy the complete link, including everything after '#'."
            : 'The key in this link is invalid. Ask the other person to share the full link again.'}
        </p>
        <a
          href="/"
          className="mt-5 inline-block rounded-lg border border-slate-700 px-4 py-2 text-sm text-slate-200 transition hover:bg-slate-800"
        >
          Back to P2P Drop
        </a>
      </div>
    )
  }

  /* ------------------------- host: not started yet ------------------------ */
  if (!room) {
    return (
      <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6">
        <h2 className="text-lg font-semibold text-slate-100">Start a live session</h2>
        <p className="mt-1 text-sm text-slate-400">
          Creates a private room for exactly two people. The AES key travels only in the
          link&apos;s <code className="font-mono">#fragment</code> — the server never sees it.
        </p>
        <ul className="mt-4 space-y-2 text-sm text-slate-400">
          <li>
            <span className="text-slate-500">1.</span> Share the link (or QR code) with your peer.
          </li>
          <li>
            <span className="text-slate-500">2.</span> Browsers connect directly — messages and
            files are encrypted end-to-end.
          </li>
          <li>
            <span className="text-slate-500">3.</span> Once connected, the signaling server is
            dropped from the path.
          </li>
        </ul>
        <button
          type="button"
          onClick={startHostSession}
          className="mt-5 w-full rounded-lg bg-violet-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-violet-500"
        >
          Create room
        </button>
      </div>
    )
  }

  /* ------------------------ waiting / share screen ------------------------ */
  if (!connected) {
    return (
      <div className="rounded-2xl border border-slate-800 bg-slate-900 p-6">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-lg font-semibold text-slate-100">Live session</h2>
          <span className="flex items-center gap-2 rounded-full border border-slate-700 bg-slate-950 px-3 py-1 text-xs text-slate-300">
            <span className={`size-2 rounded-full ${STATUS_DOT[status]}`} />
            {STATUS_COPY[status]}
          </span>
        </div>

        <p className="mt-1 text-sm text-slate-400">
          Send this link to your peer. The key is inside it — anyone with the link can join this
          room&apos;s conversation.
        </p>
        <p
          ref={linkRef}
          onClick={() => linkRef.current && selectElementText(linkRef.current)}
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
            {copied ? 'Copied!' : copyFailed ? 'Retry copy' : 'Copy link'}
          </button>
          <button
            type="button"
            onClick={() => setShowQr(true)}
            className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-200 transition hover:bg-slate-800"
          >
            Show QR
          </button>
          {roomId ? null : (
            <a
              href="/"
              className="rounded-lg border border-slate-700 px-4 py-2.5 text-sm text-slate-200 transition hover:bg-slate-800"
            >
              Cancel
            </a>
          )}
        </div>

        {copyFailed && (
          <p className="mt-2 text-xs leading-relaxed text-amber-400">
            Automatic copy was blocked — the link is selected; press Ctrl+C to copy it.
          </p>
        )}

        {(status === 'peer-left' || status === 'failed') && (
          <p className="mt-3 rounded-lg border border-amber-800 bg-amber-950/40 px-3 py-2 text-xs leading-relaxed text-amber-300">
            {status === 'peer-left'
              ? 'Your peer disconnected. Send the link again — a new peer can join this room.'
              : 'The direct connection could not be established. Check your network (both peers need WebRTC support) and try a new room.'}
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
    <div className="flex h-[34rem] flex-col rounded-2xl border border-slate-800 bg-slate-900 p-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-semibold text-slate-100">Live chat</h2>
        <div className="flex flex-wrap items-center gap-2">
          {path && (
            <span
              title="Path inferred from WebRTC stats"
              className={`rounded-full border px-3 py-1 text-xs ${
                path === 'relay'
                  ? 'border-sky-800 bg-sky-950/60 text-sky-400'
                  : 'border-slate-700 bg-slate-950 text-slate-300'
              }`}
            >
              {PATH_COPY[path]}
            </span>
          )}
          <span className="flex items-center gap-2 rounded-full border border-emerald-800 bg-emerald-950/60 px-3 py-1 text-xs text-emerald-400">
            <span className="size-2 rounded-full bg-emerald-400" />
            End-to-end encrypted · peer-to-peer
          </span>
        </div>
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
        className={`mt-3 flex-1 space-y-3 overflow-y-auto rounded-xl border p-4 transition ${
          dragging ? 'border-violet-500 bg-violet-500/10' : 'border-slate-800 bg-slate-950'
        }`}
      >
        {messages.length === 0 && (
          <p className="text-center text-sm text-slate-600">
            Connected! Messages and files here never touch the server. Paste with Ctrl+V anywhere
            to send instantly.
          </p>
        )}
        {messages.map((m) => (
          <div key={m.id} className={`flex ${m.from === 'me' ? 'justify-end' : 'justify-start'}`}>
            {m.kind === 'file' && m.file ? (
              <div className="max-w-[80%] rounded-xl border border-slate-700 bg-slate-900 px-4 py-3">
                <p className="truncate text-sm text-slate-200">{m.file.name}</p>
                <p className="mt-0.5 text-xs text-slate-500">
                  {formatBytes(m.file.bytes.length)} · {m.file.mime}
                </p>
                <button
                  type="button"
                  onClick={() => downloadFile(m.file!)}
                  className={`mt-2 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                    m.from === 'me'
                      ? 'bg-violet-600 text-white hover:bg-violet-500'
                      : 'border border-slate-700 text-slate-200 hover:bg-slate-800'
                  }`}
                >
                  Download
                </button>
              </div>
            ) : (
              <p
                className={`max-w-[80%] whitespace-pre-wrap break-words rounded-xl px-3 py-2 text-sm ${
                  m.from === 'me'
                    ? 'bg-violet-600 text-white'
                    : 'border border-slate-800 bg-slate-900 text-slate-200'
                }`}
              >
                {m.text}
              </p>
            )}
          </div>
        ))}
      </div>

      {transfer && (
        <div className="mt-3 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2">
          <div className="flex items-center justify-between gap-3 text-xs">
            <span className="truncate text-slate-300">
              {transfer.direction === 'send' ? 'Sending' : 'Receiving'} {transfer.name}
            </span>
            <span
              className={
                transfer.status === 'failed'
                  ? 'text-rose-400'
                  : transfer.status === 'active'
                    ? 'text-slate-400'
                    : 'text-emerald-400'
              }
            >
              {transfer.status === 'active'
                ? `${transfer.done}/${transfer.total} chunks`
                : TRANSFER_STATUS_COPY[transfer.status]}
            </span>
          </div>
          <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-800">
            <div
              className={`h-full rounded-full transition-all ${
                transfer.status === 'failed' ? 'bg-rose-500' : 'bg-violet-500'
              }`}
              style={{ width: `${transferPercent}%` }}
            />
          </div>
        </div>
      )}

      {sendError && (
        <p className="mt-2 rounded-lg border border-rose-800 bg-rose-950/50 px-3 py-2 text-xs text-rose-300">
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
          className="rounded-lg border border-slate-700 px-3 text-slate-300 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <PaperclipIcon />
        </button>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="Type a message…"
          className="flex-1 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2.5 text-sm text-slate-100 placeholder:text-slate-600 focus:border-violet-500 focus:outline-none"
        />
        <button
          type="submit"
          disabled={!draft.trim()}
          className="rounded-lg bg-violet-600 px-4 py-2.5 text-sm font-medium text-white transition hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-50"
        >
          Send
        </button>
      </form>
    </div>
  )
}
