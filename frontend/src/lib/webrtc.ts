/**
 * Live P2P session manager (Milestones 3 + 4).
 *
 * Owns four cooperating pieces:
 *  1. A raw WebSocket to the signaling server (`/ws/room/{roomId}`) which
 *     relays only SDP/ICE envelopes — never keys, text, or files.
 *  2. An `RTCPeerConnection` + `RTCDataChannel` pair that connects the two
 *     browsers directly (STUN for NAT traversal, optional TURN relay).
 *  3. The 21-byte typed wire protocol (`protocol.ts`): AES-256-GCM text
 *     frames and 16 KB file chunks with per-frame IVs, so even the DTLS
 *     layer is not the last line of defense (a compromised signaling server
 *     can swap certificate fingerprints, but never learn the key — it lives
 *     in the URL `#fragment`, which browsers never send to servers).
 *  4. Backpressure: sends pause above 1 MB of buffered bytes and resume on
 *     the `bufferedamountlow` event (256 KB threshold), keeping multi-MB
 *     transfers memory-safe.
 */
import { utf8Decode, utf8Encode, type Bytes } from './crypto'
import {
  bytesToHex,
  chunkBytes,
  concatBytes,
  decodeFrame,
  decryptFrame,
  encodeDone,
  encodeFileHeader,
  encryptFrame,
  MSG_DONE,
  MSG_FILE_CHUNK,
  MSG_FILE_HEADER,
  MSG_TEXT,
  parseDone,
  parseFileHeader,
  sha256Hex,
  type FileHeader,
  type TransferStatus,
} from './protocol'

const API_BASE: string = import.meta.env.VITE_API_BASE ?? 'http://localhost:8080'

const ROOM_ID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const ROOM_ID_LENGTH = 6

/** Pause sending when the data channel buffer exceeds this (plan: 1 MB). */
const PAUSE_BUFFER_BYTES = 1_048_576
/** Resume when `bufferedamountlow` reports the buffer fell to this (256 KB). */
const LOW_WATER_BUFFER_BYTES = 256 * 1024

/**
 * Backoff schedule for signaling reconnects (~60 s of delays in total): long
 * enough to outlive a cold-starting server (Render spins up in 30–50 s after
 * idle) and typical mobile network blips, short enough that a genuinely dead
 * server surfaces 'failed' within a minute.
 */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000]

/**
 * ICE servers: STUN for NAT discovery, plus a TURN relay as fallback.
 *
 * Why TURN matters: STUN only *discovers* the public address — the peers then
 * try to punch a direct path. When both sides sit behind CGNAT or symmetric
 * NAT (common on Indian mobile/DSL ISPs), hole-punching fails and without a
 * relay the session dies with "Connection failed". TURN relays the bytes when
 * no direct path exists. The browser only routes through the relay when no
 * direct pair succeeds, so easy networks keep their direct path.
 *
 * Configuration: `VITE_TURN_URL` (comma-separated URLs) / `VITE_TURN_USERNAME`
 * / `VITE_TURN_CREDENTIAL` override the relay (self-hosted coturn or another
 * provider — see README). Without them, the Metered free tier is used so
 * restrictive networks work out of the box. TURN credentials are always
 * client-visible by WebRTC design (the browser needs them to allocate) —
 * they only authorize relaying, never decrypt it: the relay only ever
 * forwards DTLS-encrypted frames that our AES-256-GCM layer already sealed,
 * and the UI labels this path "Encrypted Relay".
 *
 * URL spread: UDP 80/443 + TCP 80 + TLS 443 covers networks that block UDP
 * outright (some corporate/CGNAT firewalls drop UDP but allow 443/TCP).
 */
export function buildIceServers(): RTCIceServer[] {
  const servers: RTCIceServer[] = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun.relay.metered.ca:80'] },
  ]
  const turnUrl = import.meta.env.VITE_TURN_URL
  if (turnUrl) {
    servers.push({
      urls: turnUrl
        .split(',')
        .map((url: string) => url.trim())
        .filter(Boolean),
      username: import.meta.env.VITE_TURN_USERNAME ?? '',
      credential: import.meta.env.VITE_TURN_CREDENTIAL ?? '',
    })
  } else {
    servers.push({
      urls: [
        'turn:global.relay.metered.ca:80',
        'turn:global.relay.metered.ca:80?transport=tcp',
        'turn:global.relay.metered.ca:443',
        'turns:global.relay.metered.ca:443?transport=tcp',
      ],
      username: '23f0d23978a24b80041f1b7c',
      credential: '7V/qcFqKpERmHBMV',
    })
  }
  return servers
}

/** Lifecycle states surfaced to the UI. */
export type PeerStatus = 'waiting' | 'connecting' | 'connected' | 'peer-left' | 'failed'

/** How the two peers reached each other (from `pc.getStats()`). */
export type ConnectionPath = 'local' | 'p2p' | 'relay'

/** A file that arrived intact (SHA-256 verified) over the data channel. */
export interface ReceivedFile {
  name: string
  mime: string
  bytes: Bytes
}

/** Progress/completion notice for one transfer, in either direction. */
export interface TransferUpdate {
  direction: 'send' | 'receive'
  name: string
  /** Chunks completed so far. */
  done: number
  total: number
  /** `active` streaming · `delivered` acked by peer · `complete` verified · `failed`. */
  status: 'active' | 'delivered' | 'complete' | 'failed'
}

export interface LiveSessionHandlers {
  onStatus: (status: PeerStatus) => void
  onMessage: (text: string) => void
  onFile?: (file: ReceivedFile) => void
  onTransfer?: (update: TransferUpdate) => void
  onPath?: (path: ConnectionPath) => void
}

/** The subset of `WebSocket` the session needs — a seam for tests. */
export interface SignalingSocket {
  send(data: string): void
  close(): void
  onopen: ((event: unknown) => void) | null
  onclose: ((event: unknown) => void) | null
  onerror: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
}

export interface LiveSessionDeps {
  /** Test seam: builds the signaling socket (defaults to a real WebSocket). */
  openSocket?: () => SignalingSocket
  /** Test seam: builds the RTCPeerConnection (defaults to STUN/TURN config). */
  createPeer?: () => RTCPeerConnection
}

/** Server → client room events and relayed client → client envelopes. */
type SignalMessage =
  | { type: 'peer_joined' }
  | { type: 'peer_left' }
  | { type: 'offer'; sdp: string }
  | { type: 'answer'; sdp: string }
  | { type: 'ice'; candidate: RTCIceCandidateInit }
  | { type: 'error'; code: string }

/** Random 6-char base62 room id (~35 bits), e.g. `k3F9xQ`. */
export function generateRoomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(ROOM_ID_LENGTH))
  let id = ''
  for (const b of bytes) {
    id += ROOM_ID_ALPHABET[b % ROOM_ID_ALPHABET.length]
  }
  return id
}

/** Share URL for a peer: `/p2p/{roomId}#{base64UrlKey}` (no query, no server-side key). */
export function buildShareUrl(roomId: string, fragment: string, origin: string): string {
  return `${origin}/p2p/${roomId}#${fragment}`
}

/** `http(s)://` API base → `ws(s)://` signaling endpoint. */
export function signalingUrl(roomId: string, base: string = API_BASE): string {
  const url = new URL(base)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${url.origin}/ws/room/${roomId}`
}

/** Random 8-hex-char transfer id. */
function randomTransferId(): string {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(4)))
}

/** Is this IP in a private/link-local range (i.e. same LAN or loopback)? */
export function isPrivateIp(address: string | undefined): boolean {
  if (!address) return false
  const ip = address.toLowerCase()
  if (ip === '::1' || ip === 'localhost') return true
  if (/^f[cd]/.test(ip) || ip.startsWith('fe80')) return true // IPv6 ULA / link-local
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  if (!v4) return false
  const a = Number(v4[1])
  const b = Number(v4[2])
  if (a === 10 || a === 127) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 169 && b === 254) return true // link-local
  return false
}

/**
 * Classify a selected candidate pair: any relay hop means TURN; two private
 * addresses mean same-LAN; anything else is a direct internet path.
 */
export function classifyPath(
  local: { candidateType?: string; address?: string } | undefined,
  remote: { candidateType?: string; address?: string } | undefined,
): ConnectionPath | null {
  if (!local && !remote) return null
  if (local?.candidateType === 'relay' || remote?.candidateType === 'relay') return 'relay'
  if (isPrivateIp(local?.address) && isPrivateIp(remote?.address)) return 'local'
  return 'p2p'
}

/** Reassembly state for multi-frame text messages. */
interface PendingText {
  parts: Bytes[]
  received: number
  total: number
}

/** Reassembly state for an incoming file transfer. */
interface PendingTransfer {
  header: FileHeader
  chunks: Bytes[]
  received: number
}

/**
 * One live session between exactly two peers.
 *
 * Roles follow connection order (the server's design): the peer already
 * waiting when the second arrives receives `peer_joined` and creates the
 * offer; the newcomer answers. After a `peer_left` the survivor resets and
 * waits again, so a refresh on either side re-pairs cleanly.
 */
export class LiveSession {
  private ws: SignalingSocket | null = null
  private pc: RTCPeerConnection | null = null
  private dc: RTCDataChannel | null = null
  private signalingOpen = false
  private pendingCandidates: RTCIceCandidateInit[] = []
  /** Serializes signal handling so SDP is always processed before its ICE. */
  private chain: Promise<void> = Promise.resolve()
  /** Serializes frame handling so chunk assembly sees ordered progress. */
  private rxChain: Promise<void> = Promise.resolve()
  /** Serializes outgoing frames so transfers never interleave. */
  private sendChain: Promise<void> = Promise.resolve()
  private pendingText: PendingText | null = null
  private pendingTransfer: PendingTransfer | null = null
  private pendingSends = new Map<string, { name: string; total: number }>()
  /** Null until `start()` emits the initial 'waiting'. */
  private status: PeerStatus | null = null
  private stopped = false
  /** Pending signaling reconnect, if the backoff schedule is running. */
  private retryTimer: number | null = null
  /** Consecutive failed signaling attempts — indexes into RETRY_DELAYS_MS. */
  private attempts = 0

  private readonly roomId: string
  private readonly key: CryptoKey
  private readonly handlers: LiveSessionHandlers
  private readonly deps: LiveSessionDeps

  constructor(
    roomId: string,
    key: CryptoKey,
    handlers: LiveSessionHandlers,
    deps: LiveSessionDeps = {},
  ) {
    this.roomId = roomId
    this.key = key
    this.handlers = handlers
    this.deps = deps
  }

  /** Open the signaling socket; pairing starts once both peers are present. */
  start(): void {
    this.attempts = 0
    this.setStatus('waiting')
    this.openSignaling()
  }

  /**
   * Connect (or reconnect) the signaling socket.
   *
   * A socket that dies before the pair connects retries with backoff instead
   * of failing outright: the first attempt often hits a cold-starting server,
   * and mobile networks drop connections routinely. Rejoining is safe — the
   * survivor receives `peer_joined` and re-offers, exactly like a first
   * pairing (both sides reset their peer connection on that message). Only
   * exhausting the schedule surfaces 'failed'.
   */
  private openSignaling(): void {
    // The DOM `WebSocket` handler signatures are nominally stricter than this
    // structural seam (contravariant event params) — same contract, one cast.
    const ws: SignalingSocket = this.deps.openSocket
      ? this.deps.openSocket()
      : (new WebSocket(signalingUrl(this.roomId)) as unknown as SignalingSocket)
    this.ws = ws

    ws.onopen = () => {
      this.signalingOpen = true
      this.attempts = 0 // stable — a later drop restarts the backoff schedule
    }
    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return
      const raw = event.data
      this.chain = this.chain
        .then(() => this.handleSignal(raw))
        .catch((err: unknown) => {
          console.error('signaling message failed', err)
        })
    }
    ws.onclose = () => {
      this.signalingOpen = false
      if (this.stopped || this.status === 'connected') return
      // The other side closes its socket the moment the data channel opens;
      // if ours is open too, the handshake won regardless of socket order.
      if (this.dc && this.dc.readyState === 'open') {
        this.setStatus('connected')
        return
      }
      if (this.attempts < RETRY_DELAYS_MS.length) {
        const delay = RETRY_DELAYS_MS[this.attempts]!
        this.attempts++
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null
          if (!this.stopped && this.status !== 'connected') this.openSignaling()
        }, delay)
        return
      }
      // A dropped socket while mid-handshake may still complete via already
      // trickled ICE — the peer connection's own state decides that case.
      if (this.status === 'waiting' || this.status === 'connecting') {
        this.setStatus('failed')
      }
    }
    ws.onerror = () => {
      // A WebSocket error is always followed by close; nothing to do here.
    }
  }

  /** Encrypt a chat message and push it over the data channel. */
  async sendText(text: string): Promise<void> {
    this.requireOpenChannel()
    const parts = chunkBytes(utf8Encode(text))
    if (parts.length === 0) parts.push(new Uint8Array(0) as Bytes)
    const total = parts.length
    return this.enqueue(async () => {
      for (let i = 0; i < total; i++) {
        await this.sendRaw(await encryptFrame(this.key, MSG_TEXT, i, total, parts[i]!))
      }
    })
  }

  /**
   * Send a file as a header frame (name/MIME/SHA-256) followed by 16 KB
   * encrypted chunks and a completion frame. Resolves when everything is
   * queued on the wire; `onTransfer` reports progress and the receiver's
   * eventual `delivered` ack.
   */
  async sendFile(file: { name: string; mime: string; bytes: Bytes }): Promise<void> {
    this.requireOpenChannel()
    const id = randomTransferId()
    const chunks = chunkBytes(file.bytes)
    const header: FileHeader = {
      id,
      name: file.name,
      mime: file.mime,
      size: file.bytes.length,
      sha256: await sha256Hex(file.bytes),
      totalChunks: chunks.length,
    }
    this.pendingSends.set(id, { name: file.name, total: chunks.length })
    this.emitTransfer({
      direction: 'send',
      name: file.name,
      done: 0,
      total: chunks.length,
      status: 'active',
    })

    try {
      await this.enqueue(async () => {
        await this.sendRaw(
          await encryptFrame(this.key, MSG_FILE_HEADER, 0, 1, encodeFileHeader(header)),
        )
        for (let i = 0; i < chunks.length; i++) {
          await this.sendRaw(
            await encryptFrame(this.key, MSG_FILE_CHUNK, i, chunks.length, chunks[i]!),
          )
          this.emitTransfer({
            direction: 'send',
            name: file.name,
            done: i + 1,
            total: chunks.length,
            status: 'active',
          })
        }
        await this.sendRaw(await encryptFrame(this.key, MSG_DONE, 0, 1, encodeDone({ id })))
      })
    } catch (error) {
      this.pendingSends.delete(id)
      this.emitTransfer({
        direction: 'send',
        name: file.name,
        done: 0,
        total: chunks.length,
        status: 'failed',
      })
      throw error
    }
  }

  /** Tear everything down (component unmount / retry). */
  close(): void {
    this.stopped = true
    this.resetPeer()
    this.closeSignaling()
  }

  /* ---------------------------- signaling ---------------------------- */

  private async handleSignal(raw: string): Promise<void> {
    if (this.stopped) return
    let message: SignalMessage
    try {
      message = JSON.parse(raw) as SignalMessage
    } catch {
      return // malformed relay payload — ignore
    }
    switch (message.type) {
      case 'peer_joined':
        await this.onPeerJoined()
        break
      case 'offer':
        await this.onOffer(message.sdp)
        break
      case 'answer':
        await this.onAnswer(message.sdp)
        break
      case 'ice':
        await this.onRemoteIce(message.candidate)
        break
      case 'peer_left':
        this.onPeerLeft()
        break
      case 'error':
        if (this.status !== 'connected') this.setStatus('failed')
        break
      default:
        break
    }
  }

  /** We were waiting and the second peer arrived: create the offer. */
  private async onPeerJoined(): Promise<void> {
    this.resetPeer()
    // Anything queued belongs to an earlier pairing attempt — drop it. (The
    // newcomer has not sent anything yet, so nothing valid is lost here.)
    this.pendingCandidates = []
    this.setStatus('connecting')
    const pc = this.createPeer()
    this.pc = pc
    const dc = pc.createDataChannel('p2p', { ordered: true })
    this.wireDataChannel(dc)

    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    this.sendSignal({ type: 'offer', sdp: offer.sdp ?? '' })
  }

  /** We are the newcomer: answer the host's offer. */
  private async onOffer(sdp: string): Promise<void> {
    this.resetPeer()
    this.setStatus('connecting')
    const pc = this.createPeer()
    this.pc = pc
    pc.ondatachannel = (event) => this.wireDataChannel(event.channel)

    await pc.setRemoteDescription({ type: 'offer', sdp })
    await this.flushPendingCandidates()
    const answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)
    this.sendSignal({ type: 'answer', sdp: answer.sdp ?? '' })
  }

  private async onAnswer(sdp: string): Promise<void> {
    if (!this.pc) return
    await this.pc.setRemoteDescription({ type: 'answer', sdp })
    await this.flushPendingCandidates()
  }

  private async onRemoteIce(candidate: RTCIceCandidateInit): Promise<void> {
    if (this.pc?.remoteDescription) {
      try {
        await this.pc.addIceCandidate(candidate)
      } catch {
        // Candidates can race a closing connection — safe to drop.
      }
    } else {
      this.pendingCandidates.push(candidate)
    }
  }

  private onPeerLeft(): void {
    // Our socket stays open for the next peer; reset the dead connection.
    this.resetPeer()
    if (this.status !== 'failed') {
      this.setStatus('waiting')
    }
  }

  /* --------------------------- WebRTC --------------------------- */

  private createPeer(): RTCPeerConnection {
    const pc = this.deps.createPeer
      ? this.deps.createPeer()
      : new RTCPeerConnection({ iceServers: buildIceServers() })
    // Trickle ICE to the peer over the signaling socket. Early candidates can
    // out-race the offer send, so the receiver must tolerate ICE-before-offer.
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.sendSignal({ type: 'ice', candidate: event.candidate.toJSON() })
      }
    }
    return pc
  }

  private wireDataChannel(dc: RTCDataChannel): void {
    this.dc = dc
    dc.binaryType = 'arraybuffer'
    dc.bufferedAmountLowThreshold = LOW_WATER_BUFFER_BYTES
    dc.onopen = () => {
      this.setStatus('connected')
      // Handshake done — the server's job is over (plan: close on open).
      this.closeSignaling()
      void this.reportConnectionPath()
    }
    dc.onmessage = (event) => {
      if (!(event.data instanceof ArrayBuffer)) return
      const bytes = new Uint8Array(event.data)
      // Ordered channel, but decryption is async — chain keeps parts in order.
      this.rxChain = this.rxChain
        .then(() => this.handleFrame(bytes))
        .catch((err: unknown) => {
          console.error('frame handling failed', err)
        })
    }
    dc.onclose = () => {
      if (this.stopped) return
      if (this.status === 'failed') return
      this.setStatus('peer-left')
    }
  }

  /** Ask `pc.getStats()` how we reached the peer and surface it. */
  private async reportConnectionPath(): Promise<void> {
    const pc = this.pc
    if (!pc || !this.handlers.onPath || typeof pc.getStats !== 'function') return
    try {
      const report = await pc.getStats()
      const entries: Array<Record<string, unknown>> = []
      report.forEach((entry: Record<string, unknown>) => entries.push(entry))

      // Preferred: the transport's selected pair (Chrome); fallback: the
      // nominated succeeded pair (Firefox).
      const transport = entries.find((e) => e.type === 'transport' && e.selectedCandidatePairId)
      let pair = transport
        ? entries.find((e) => e.id === transport.selectedCandidatePairId)
        : undefined
      if (!pair) {
        pair = entries.find(
          (e) =>
            e.type === 'candidate-pair' &&
            e.state === 'succeeded' &&
            (e.nominated === true || e.selected === true),
        )
      }
      if (!pair) return
      const local = entries.find((e) => e.id === pair!.localCandidateId)
      const remote = entries.find((e) => e.id === pair!.remoteCandidateId)
      const path = classifyPath(
        local as { candidateType?: string; address?: string } | undefined,
        remote as { candidateType?: string; address?: string } | undefined,
      )
      if (path) this.handlers.onPath?.(path)
    } catch {
      // Stats are best-effort — the badge simply stays hidden.
    }
  }

  /* ------------------------ wire protocol ------------------------ */

  private async handleFrame(bytes: Bytes): Promise<void> {
    if (this.stopped) return
    const frame = decodeFrame(bytes)
    if (!frame) return // structurally invalid — drop before any crypto
    let payload: Bytes
    try {
      payload = await decryptFrame(this.key, frame)
    } catch {
      return // GCM auth failure: tampered or wrong-key frame — drop it.
    }

    switch (frame.type) {
      case MSG_TEXT:
        this.onTextFrame(frame.chunkIndex, frame.totalChunks, payload)
        break
      case MSG_FILE_HEADER:
        this.onFileHeaderFrame(payload)
        break
      case MSG_FILE_CHUNK:
        await this.onFileChunkFrame(frame.chunkIndex, payload)
        break
      case MSG_DONE:
        this.onDoneFrame(payload)
        break
    }
  }

  /** Single-frame texts deliver immediately; multi-frame texts reassemble. */
  private onTextFrame(index: number, total: number, payload: Bytes): void {
    if (total === 1) {
      this.pendingText = null
      this.handlers.onMessage(utf8Decode(payload))
      return
    }
    if (!this.pendingText || this.pendingText.received !== index || this.pendingText.total !== total) {
      this.pendingText = { parts: [], received: 0, total }
    }
    this.pendingText.parts.push(payload)
    this.pendingText.received++
    if (this.pendingText.received === this.pendingText.total) {
      const joined = concatBytes(this.pendingText.parts)
      this.pendingText = null
      this.handlers.onMessage(utf8Decode(joined))
    }
  }

  private onFileHeaderFrame(payload: Bytes): void {
    const header = parseFileHeader(payload)
    if (!header) return // hostile or malformed metadata — cannot even trust its id
    // A new header supersedes any half-received transfer (ordered channel
    // means this only happens after the previous transfer completed).
    this.pendingTransfer = null
    if (header.totalChunks === 0) {
      void this.finishTransfer(header, []) // empty file: nothing to assemble
      return
    }
    this.pendingTransfer = { header, chunks: [], received: 0 }
    this.emitTransfer({
      direction: 'receive',
      name: header.name,
      done: 0,
      total: header.totalChunks,
      status: 'active',
    })
  }

  private async onFileChunkFrame(index: number, payload: Bytes): Promise<void> {
    const transfer = this.pendingTransfer
    if (!transfer) return // chunk without a header — drop
    if (index !== transfer.received) {
      // Out of sync on an ordered channel means lost state — abandon.
      this.pendingTransfer = null
      this.emitTransfer({
        direction: 'receive',
        name: transfer.header.name,
        done: transfer.received,
        total: transfer.header.totalChunks,
        status: 'failed',
      })
      return
    }
    transfer.chunks.push(payload)
    transfer.received++
    this.emitTransfer({
      direction: 'receive',
      name: transfer.header.name,
      done: transfer.received,
      total: transfer.header.totalChunks,
      status: 'active',
    })
    if (transfer.received === transfer.header.totalChunks) {
      this.pendingTransfer = null
      await this.finishTransfer(transfer.header, transfer.chunks)
    }
  }

  /** Verify the assembled file against its declared SHA-256, then ack. */
  private async finishTransfer(header: FileHeader, chunks: Bytes[]): Promise<void> {
    const bytes = concatBytes(chunks)
    let ok = bytes.length === header.size
    if (ok) {
      ok = (await sha256Hex(bytes)) === header.sha256
    }
    if (ok) {
      this.emitTransfer({
        direction: 'receive',
        name: header.name,
        done: header.totalChunks,
        total: header.totalChunks,
        status: 'complete',
      })
      this.handlers.onFile?.({ name: header.name, mime: header.mime, bytes })
    } else {
      this.emitTransfer({
        direction: 'receive',
        name: header.name,
        done: header.totalChunks,
        total: header.totalChunks,
        status: 'failed',
      })
    }
    await this.sendAck(header.id, ok ? 'ok' : 'hash_mismatch')
  }

  /** Receiver's ack arrives here on the sending side. */
  private onDoneFrame(payload: Bytes): void {
    const done = parseDone(payload)
    if (!done?.status) return // plain completion marker (sender → receiver)
    const pending = this.pendingSends.get(done.id)
    if (!pending) return
    this.pendingSends.delete(done.id)
    this.emitTransfer({
      direction: 'send',
      name: pending.name,
      done: pending.total,
      total: pending.total,
      status: done.status === 'ok' ? 'delivered' : 'failed',
    })
  }

  private async sendAck(id: string, status: TransferStatus): Promise<void> {
    try {
      await this.sendRaw(await encryptFrame(this.key, MSG_DONE, 0, 1, encodeDone({ id, status })))
    } catch {
      // Peer already gone — nothing to ack.
    }
  }

  /* ------------------------- sending plumbing ------------------------- */

  private requireOpenChannel(): void {
    if (!this.dc || this.dc.readyState !== 'open') {
      throw new Error('Peer connection is not open')
    }
  }

  /** Run outgoing work strictly in submission order (no interleaving). */
  private enqueue(op: () => Promise<void>): Promise<void> {
    const run = this.sendChain.then(op, op)
    this.sendChain = run.then(
      () => {},
      () => {},
    )
    return run
  }

  /**
   * One backpressure-aware send: pause when the buffer is above 1 MB and
   * wait for `bufferedamountlow` (256 KB threshold) before continuing.
   */
  private async sendRaw(frame: Bytes): Promise<void> {
    this.requireOpenChannel()
    const dc = this.dc!
    if (dc.bufferedAmount > PAUSE_BUFFER_BYTES) {
      await this.waitForBufferLow(dc)
    }
    dc.send(frame)
  }

  private waitForBufferLow(dc: RTCDataChannel): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onLow = () => {
        cleanup()
        resolve()
      }
      const onClose = () => {
        cleanup()
        reject(new Error('Peer connection is not open'))
      }
      const cleanup = () => {
        dc.removeEventListener('bufferedamountlow', onLow)
        dc.removeEventListener('close', onClose)
      }
      dc.addEventListener('bufferedamountlow', onLow, { once: true })
      dc.addEventListener('close', onClose, { once: true })
      // Re-check after attaching: the buffer may have already drained.
      if (dc.bufferedAmount <= LOW_WATER_BUFFER_BYTES) onLow()
    })
  }

  private emitTransfer(update: TransferUpdate): void {
    try {
      this.handlers.onTransfer?.(update)
    } catch {
      // A UI callback must never break the wire protocol.
    }
  }

  /* ---------------------------- plumbing ---------------------------- */

  private async flushPendingCandidates(): Promise<void> {
    if (!this.pc) return
    const queued = this.pendingCandidates
    this.pendingCandidates = []
    for (const candidate of queued) {
      try {
        await this.pc.addIceCandidate(candidate)
      } catch {
        // Ignore candidates that can no longer be applied.
      }
    }
  }

  private resetPeer(): void {
    const dc = this.dc
    if (dc) {
      dc.onopen = null
      dc.onmessage = null
      dc.onclose = null
      try {
        dc.close()
      } catch {
        // Already closed.
      }
      this.dc = null
    }
    const pc = this.pc
    if (pc) {
      pc.onicecandidate = null
      pc.ondatachannel = null
      pc.onconnectionstatechange = null
      try {
        pc.close()
      } catch {
        // Already closed.
      }
      this.pc = null
    }
    // In-flight transfer state belongs to the dead connection.
    this.pendingText = null
    this.pendingTransfer = null
    this.pendingSends.clear()
    // NOTE: pendingCandidates is deliberately kept — an ICE candidate may
    // legitimately arrive before the offer that creates this peer connection.
  }

  private closeSignaling(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    const ws = this.ws
    this.ws = null
    this.signalingOpen = false
    if (!ws) return
    ws.onopen = null
    ws.onclose = null
    ws.onerror = null
    ws.onmessage = null
    try {
      ws.close()
    } catch {
      // Already closed.
    }
  }

  private sendSignal(message: SignalMessage): void {
    if (!this.signalingOpen || !this.ws) return
    try {
      this.ws.send(JSON.stringify(message))
    } catch {
      // Socket died mid-send; close/error handling covers recovery.
    }
  }

  private setStatus(status: PeerStatus): void {
    if (this.status === status) return
    this.status = status
    this.handlers.onStatus(status)
  }
}
