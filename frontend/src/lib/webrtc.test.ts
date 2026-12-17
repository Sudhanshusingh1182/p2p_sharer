import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKey, utf8Encode, type Bytes } from './crypto'
import {
  CHUNK_BYTES,
  decodeFrame,
  decryptFrame,
  encryptFrame,
  encodeFileHeader,
  MSG_DONE,
  MSG_FILE_CHUNK,
  MSG_FILE_HEADER,
  MSG_TEXT,
} from './protocol'
import {
  buildIceServers,
  buildShareUrl,
  classifyPath,
  generateRoomId,
  isPrivateIp,
  LiveSession,
  signalingUrl,
  type PeerStatus,
  type SignalingSocket,
  type TransferUpdate,
} from './webrtc'

/* ------------------------------ test fakes ------------------------------ */

class FakeSocket implements SignalingSocket {
  sent: string[] = []
  closed = false
  onopen: ((event: unknown) => void) | null = null
  onclose: ((event: unknown) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.closed = true
    this.onclose?.({})
  }

  /* test helpers */
  open(): void {
    this.onopen?.({})
  }

  receive(message: object | string): void {
    this.onmessage?.({ data: typeof message === 'string' ? message : JSON.stringify(message) })
  }
}

class FakeDataChannel {
  readyState: RTCDataChannelState = 'connecting'
  binaryType = ''
  bufferedAmount = 0
  bufferedAmountLowThreshold = 0
  sent: (string | ArrayBuffer | ArrayBufferView)[] = []
  closedByUs = false
  onopen: ((event: unknown) => void) | null = null
  onclose: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  private listeners = new Map<string, Set<(event?: unknown) => void>>()

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    this.sent.push(data)
  }

  close(): void {
    this.closedByUs = true
    this.readyState = 'closed'
    this.onclose?.({})
  }

  addEventListener(type: string, callback: (event?: unknown) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)!.add(callback)
  }

  removeEventListener(type: string, callback: (event?: unknown) => void): void {
    this.listeners.get(type)?.delete(callback)
  }

  /* test helpers */
  open(): void {
    this.readyState = 'open'
    this.onopen?.({})
  }

  receive(bytes: Uint8Array): void {
    this.onmessage?.({
      data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    })
  }

  fire(type: string): void {
    for (const cb of this.listeners.get(type) ?? []) cb({})
  }
}

class FakePeerConnection {
  localDescription: RTCSessionDescriptionInit | null = null
  remoteDescription: RTCSessionDescriptionInit | null = null
  addedCandidates: RTCIceCandidateInit[] = []
  createdChannels: FakeDataChannel[] = []
  closed = false
  ondatachannel: ((event: { channel: FakeDataChannel }) => void) | null = null

  createDataChannel(_label: string): FakeDataChannel {
    const dc = new FakeDataChannel()
    this.createdChannels.push(dc)
    return dc
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: 'v=0 fake-offer' }
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: 'v=0 fake-answer' }
  }

  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.localDescription = description
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = description
  }

  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    this.addedCandidates.push(candidate)
  }

  close(): void {
    this.closed = true
  }

  asRTCPeerConnection(): RTCPeerConnection {
    return this as unknown as RTCPeerConnection
  }
}

/**
 * Drain pending promise chains. Several macrotask turns (not one) so that
 * chains interleaved with Web Crypto completions settle even under CPU load.
 */
async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

/** Poll until `condition` holds (bounded) — for crypto-delivery assertions. */
async function until(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) return // let the assertion fail with a diff
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

type ExtraHandlers = {
  onFile?: (file: { name: string; mime: string; bytes: Bytes }) => void
  onTransfer?: (update: TransferUpdate) => void
  onPath?: (path: 'local' | 'p2p' | 'relay') => void
}

interface Harness {
  socket: FakeSocket
  peer: FakePeerConnection
  session: LiveSession
  statuses: PeerStatus[]
}

async function makeSession(
  roomId: string,
  key: CryptoKey,
  onMessage: (text: string) => void = () => {},
  extra: ExtraHandlers = {},
): Promise<Harness> {
  const socket = new FakeSocket()
  const peer = new FakePeerConnection()
  const statuses: PeerStatus[] = []
  const session = new LiveSession(
    roomId,
    key,
    {
      onStatus: (status) => statuses.push(status),
      onMessage,
      onFile: extra.onFile,
      onTransfer: extra.onTransfer,
      onPath: extra.onPath,
    },
    {
      openSocket: () => socket,
      createPeer: () => peer.asRTCPeerConnection(),
    },
  )
  session.start()
  socket.open()
  await flush()
  return { socket, peer, session, statuses }
}

/**
 * Run the full offer/answer handshake over fake signaling and open both
 * sides of the data channel. Returns both sessions plus both channel fakes.
 */
async function connectPair(
  host: Harness,
  joiner: Harness,
): Promise<{ hostDc: FakeDataChannel; joinerDc: FakeDataChannel }> {
  host.socket.receive({ type: 'peer_joined' })
  await flush()
  joiner.socket.receive(JSON.parse(host.socket.sent[0]!))
  await flush()
  host.socket.receive(JSON.parse(joiner.socket.sent[0]!))
  await flush()

  const joinerDc = new FakeDataChannel()
  joiner.peer.ondatachannel!({ channel: joinerDc })
  const hostDc = host.peer.createdChannels[0]!
  hostDc.open()
  joinerDc.open()
  await flush()
  return { hostDc, joinerDc }
}

/** Forward everything the receiver sent back to the sender (bidirectional channel). */
function pumpAck(joinerDc: FakeDataChannel, hostDc: FakeDataChannel): void {
  for (const frame of joinerDc.sent) {
    if (frame instanceof Uint8Array) hostDc.receive(frame)
  }
  joinerDc.sent.length = 0
}

/* -------------------------------- helpers -------------------------------- */

describe('pure helpers', () => {
  it('generates a 6-char base62 room id', () => {
    for (let i = 0; i < 50; i++) {
      const id = generateRoomId()
      expect(id).toMatch(/^[A-Za-z0-9]{6}$/)
    }
  })

  it('builds the share url as /p2p/{roomId}#{fragment}', () => {
    expect(buildShareUrl('k3F9xQ', 'abcDEF-123', 'http://localhost:5173')).toBe(
      'http://localhost:5173/p2p/k3F9xQ#abcDEF-123',
    )
  })

  it('maps the API base to a ws:// signaling endpoint', () => {
    expect(signalingUrl('abc123', 'http://localhost:8080')).toBe(
      'ws://localhost:8080/ws/room/abc123',
    )
    expect(signalingUrl('abc123', 'https://app.example')).toBe(
      'wss://app.example/ws/room/abc123',
    )
  })
})

describe('connection path classification', () => {
  it('recognizes private/loopback addresses', () => {
    expect(isPrivateIp('192.168.1.7')).toBe(true)
    expect(isPrivateIp('10.0.0.2')).toBe(true)
    expect(isPrivateIp('172.16.5.5')).toBe(true)
    expect(isPrivateIp('172.32.0.1')).toBe(false) // outside 172.16/12
    expect(isPrivateIp('127.0.0.1')).toBe(true)
    expect(isPrivateIp('::1')).toBe(true)
    expect(isPrivateIp('fe80::1')).toBe(true)
    expect(isPrivateIp('fd00::1')).toBe(true)
    expect(isPrivateIp('8.8.8.8')).toBe(false)
    expect(isPrivateIp(undefined)).toBe(false)
  })

  it('classifies relay, LAN, and internet paths', () => {
    expect(
      classifyPath(
        { candidateType: 'relay', address: '1.2.3.4' },
        { candidateType: 'host', address: '192.168.1.7' },
      ),
    ).toBe('relay')
    expect(
      classifyPath(
        { candidateType: 'host', address: '192.168.1.7' },
        { candidateType: 'host', address: '192.168.1.9' },
      ),
    ).toBe('local')
    expect(
      classifyPath(
        { candidateType: 'srflx', address: '203.0.113.5' },
        { candidateType: 'srflx', address: '198.51.100.9' },
      ),
    ).toBe('p2p')
    expect(classifyPath(undefined, undefined)).toBeNull()
  })
})

describe('buildIceServers', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('ships STUN plus the Metered TURN relay by default', () => {
    const servers = buildIceServers()

    expect(servers[0]!.urls).toEqual([
      'stun:stun.l.google.com:19302',
      'stun:stun.relay.metered.ca:80',
    ])
    const turn = servers.find((s) => String(s.urls).includes('global.relay.metered.ca'))
    expect(turn).toBeDefined()
    expect(turn!.username).toBe('23f0d23978a24b80041f1b7c')
    expect(turn!.credential).toBe('7V/qcFqKpERmHBMV')
    // UDP + TCP + TLS spread, and the dead Open Relay is gone.
    const urls = turn!.urls as string[]
    expect(urls).toHaveLength(4)
    expect(urls.some((u) => u.includes('transport=tcp'))).toBe(true)
    expect(urls.some((u) => u.startsWith('turns:'))).toBe(true)
    expect(JSON.stringify(servers)).not.toContain('openrelay')
  })

  it('VITE_TURN_URL overrides the relay (comma-separated → array)', () => {
    vi.stubEnv('VITE_TURN_URL', 'turn:coturn.example:3478, turns:coturn.example:5349')
    vi.stubEnv('VITE_TURN_USERNAME', 'alice')
    vi.stubEnv('VITE_TURN_CREDENTIAL', 's3cret')

    const servers = buildIceServers()
    const turn = servers.find((s) => String(s.urls).includes('coturn.example'))

    expect(turn).toBeDefined()
    expect(turn!.urls).toEqual(['turn:coturn.example:3478', 'turns:coturn.example:5349'])
    expect(turn!.username).toBe('alice')
    expect(turn!.credential).toBe('s3cret')
    expect(JSON.stringify(servers)).not.toContain('global.relay.metered.ca')
  })
})

/* ----------------------------- LiveSession ----------------------------- */

describe('LiveSession signaling', () => {
  let key: CryptoKey

  beforeEach(async () => {
    key = await generateKey()
  })

  it('creates an offer when the second peer joins', async () => {
    const { socket, peer, statuses } = await makeSession('roomAA', key)

    expect(statuses).toEqual(['waiting'])
    socket.receive({ type: 'peer_joined' })
    await flush()

    expect(statuses).toContain('connecting')
    expect(peer.localDescription?.type).toBe('offer')
    expect(peer.createdChannels).toHaveLength(1)
    expect(socket.sent).toHaveLength(1)
    const sent = JSON.parse(socket.sent[0]!) as { type: string; sdp: string }
    expect(sent.type).toBe('offer')
    expect(sent.sdp).toContain('fake-offer')
  })

  it('answers an incoming offer', async () => {
    const { socket, peer, statuses } = await makeSession('roomBB', key)

    socket.receive({ type: 'offer', sdp: 'v=0 their-offer' })
    await flush()

    expect(peer.remoteDescription?.sdp).toBe('v=0 their-offer')
    expect(peer.localDescription?.type).toBe('answer')
    const sent = JSON.parse(socket.sent[0]!) as { type: string; sdp: string }
    expect(sent.type).toBe('answer')
    expect(statuses).toContain('connecting')
  })

  it('queues ICE candidates that arrive before the offer', async () => {
    const { socket, peer } = await makeSession('roomCC', key)

    socket.receive({ type: 'ice', candidate: { candidate: 'early' } })
    await flush()
    expect(peer.addedCandidates).toHaveLength(0)

    socket.receive({ type: 'offer', sdp: 'v=0 their-offer' })
    await flush()

    expect(peer.addedCandidates).toHaveLength(1)
    expect(peer.addedCandidates[0]!.candidate).toBe('early')
  })

  it('marks failure when the room is full', async () => {
    const { socket, statuses } = await makeSession('roomDD', key)

    socket.receive({ type: 'error', code: 'room_full' })
    await flush()

    expect(statuses).toContain('failed')
  })

  it('returns to waiting when the peer leaves before connecting', async () => {
    const { socket, statuses } = await makeSession('roomEE', key)

    socket.receive({ type: 'peer_joined' })
    await flush()
    socket.receive({ type: 'peer_left' })
    await flush()

    expect(statuses.at(-1)).toBe('waiting')
  })

  it('reconnects the signaling socket with backoff instead of failing at once', async () => {
    const { socket, statuses, session } = await makeSession('roomRR', key)

    // The socket dies before pairing (cold start, network blip). Previously
    // this was an instant 'failed'; now the first retry lands after 1 s.
    socket.close()
    expect(statuses).not.toContain('failed')
    expect(statuses.at(-1)).toBe('waiting')

    await new Promise((resolve) => setTimeout(resolve, 1_100))
    socket.open() // the retried connection succeeds
    await flush()

    expect(statuses).not.toContain('failed')
    expect(statuses.at(-1)).toBe('waiting')
    session.close()
  })

  it('cancels a pending reconnect when the session closes', async () => {
    const { socket, session } = await makeSession('roomSS', key)

    socket.close() // schedules the 1 s retry
    session.close() // closeSignaling must cancel it

    await new Promise((resolve) => setTimeout(resolve, 1_300))
    expect(socket.onopen).toBeNull() // no zombie reconnect happened
  })

  it('ignores malformed signaling payloads', async () => {
    const { socket, peer } = await makeSession('roomFF', key)

    socket.receive('not json at all')
    socket.receive({ type: 'telepathy' })
    socket.receive('[1,2,3]')
    await flush()

    expect(socket.sent).toHaveLength(0)
    expect(peer.createdChannels).toHaveLength(0)
  })
})

describe('LiveSession data channel', () => {
  let key: CryptoKey

  beforeEach(async () => {
    key = await generateKey()
  })

  it('completes the handshake and closes both signaling sockets on open', async () => {
    const host = await makeSession('roomGG', key)
    const joiner = await makeSession('roomGG', key)
    await connectPair(host, joiner)

    expect(host.statuses.at(-1)).toBe('connected')
    expect(joiner.statuses.at(-1)).toBe('connected')
    expect(host.socket.closed).toBe(true)
    expect(joiner.socket.closed).toBe(true)
  })

  it('exchanges AES-GCM encrypted messages over the data channel', async () => {
    const received: string[] = []
    const host = await makeSession('roomHH', key)
    const joiner = await makeSession('roomHH', key, (text) => received.push(text))
    const { hostDc, joinerDc } = await connectPair(host, joiner)

    await host.session.sendText('hello over dtls')
    expect(hostDc.sent).toHaveLength(1)

    // The frame on the wire must be opaque — no plaintext anywhere.
    const frame = hostDc.sent[0] as Bytes
    expect(new TextDecoder().decode(frame)).not.toContain('hello over dtls')
    expect(decodeFrame(frame)?.type).toBe(MSG_TEXT)

    joinerDc.receive(frame)
    await until(() => received.length > 0)
    expect(received).toEqual(['hello over dtls'])
  })

  it('reassembles text messages larger than one 16 KB chunk', async () => {
    const received: string[] = []
    const host = await makeSession('roomHH2', key)
    const joiner = await makeSession('roomHH2', key, (text) => received.push(text))
    const { hostDc, joinerDc } = await connectPair(host, joiner)

    const big = 'x'.repeat(CHUNK_BYTES + 5000)
    await host.session.sendText(big)
    expect(hostDc.sent).toHaveLength(2)

    for (const sent of hostDc.sent) joinerDc.receive(sent as Bytes)
    await until(() => received.length > 0)
    expect(received[0]).toBe(big)
  })

  it('drops frames that fail authentication (wrong key or tampering)', async () => {
    const received: string[] = []
    const otherKey = await generateKey()
    const host = await makeSession('roomII', key)
    const joiner = await makeSession('roomII', key, (text) => received.push(text))
    const { joinerDc } = await connectPair(host, joiner)

    // A frame encrypted under a different key must never surface.
    const forged = await encryptFrame(otherKey, MSG_TEXT, 0, 1, utf8Encode('forged message'))
    joinerDc.receive(forged)
    await flush()
    expect(received).toEqual([])

    // A corrupted byte in the ciphertext must fail GCM auth too.
    const legit = await encryptFrame(key, MSG_TEXT, 0, 1, utf8Encode('real message'))
    legit[legit.length - 1]! ^= 0xff
    joinerDc.receive(legit)
    await flush()
    expect(received).toEqual([])
  })

  it('throws when sending before the channel is open', async () => {
    const { session } = await makeSession('roomJJ', key)
    await expect(session.sendText('too early')).rejects.toThrow('not open')
  })
})

describe('LiveSession file transfer', () => {
  let key: CryptoKey

  beforeEach(async () => {
    key = await generateKey()
  })

  function patternedBytes(length: number): Bytes {
    const bytes = new Uint8Array(length)
    for (let i = 0; i < length; i++) bytes[i] = i % 251
    return bytes as Bytes
  }

  it('delivers a multi-chunk file with a verified SHA-256 and ack', async () => {
    const receivedFiles: { name: string; mime: string; bytes: Bytes }[] = []
    const sendUpdates: TransferUpdate[] = []
    const host = await makeSession('roomFT', key, () => {}, { onTransfer: (u) => sendUpdates.push(u) })
    const joiner = await makeSession('roomFT', key, () => {}, { onFile: (f) => receivedFiles.push(f) })
    const { hostDc, joinerDc } = await connectPair(host, joiner)

    const payload = patternedBytes(CHUNK_BYTES * 2 + 1000)
    const sending = host.session.sendFile({ name: 'video.mp4', mime: 'video/mp4', bytes: payload })
    await sending

    // Header frame first, then chunks, then the completion marker.
    expect(hostDc.sent).toHaveLength(5) // header + 3 chunks + done
    expect(decodeFrame(hostDc.sent[0] as Bytes)!.type).toBe(MSG_FILE_HEADER)
    const chunkTypes = hostDc.sent
      .slice(1, 4)
      .map((f) => decodeFrame(f as Bytes)!.type)
    expect(chunkTypes).toEqual([MSG_FILE_CHUNK, MSG_FILE_CHUNK, MSG_FILE_CHUNK])
    expect(decodeFrame(hostDc.sent[4] as Bytes)!.type).toBe(MSG_DONE)

    // Hand every frame to the receiver (as the real channel would).
    for (const sent of hostDc.sent) joinerDc.receive(sent as Bytes)
    await until(() => receivedFiles.length > 0)

    const file = receivedFiles[0]!
    expect(file.name).toBe('video.mp4')
    expect(file.mime).toBe('video/mp4')
    expect(Array.from(file.bytes)).toEqual(Array.from(payload))

    // The receiver's ack travels back and marks the send 'delivered'.
    await until(() => joinerDc.sent.length > 0)
    pumpAck(joinerDc, hostDc)
    await until(() => sendUpdates.some((u) => u.status === 'delivered'))
    const delivered = sendUpdates.find((u) => u.status === 'delivered')!
    expect(delivered.name).toBe('video.mp4')
    expect(delivered.total).toBe(3)
  })

  it('rejects a transfer whose content does not match the declared hash', async () => {
    const receivedFiles: { name: string; mime: string; bytes: Bytes }[] = []
    const sendUpdates: TransferUpdate[] = []
    const receiveUpdates: TransferUpdate[] = []
    const host = await makeSession('roomFT2', key, () => {}, {
      onTransfer: (u) => sendUpdates.push(u),
    })
    const joiner = await makeSession('roomFT2', key, () => {}, {
      onFile: (f) => receivedFiles.push(f),
      onTransfer: (u) => receiveUpdates.push(u),
    })
    const { hostDc, joinerDc } = await connectPair(host, joiner)

    const payload = patternedBytes(3000)
    await host.session.sendFile({
      name: 'invoice.pdf',
      mime: 'application/pdf',
      bytes: payload,
    })
    expect(hostDc.sent).toHaveLength(3) // header + 1 chunk + done

    // Simulate content whose bytes differ from what the header committed to
    // (valid GCM, wrong plaintext — e.g. a peer re-encrypting altered data):
    // decrypt the chunk, mutate it, re-encrypt under the same key.
    const chunkFrame = decodeFrame(hostDc.sent[1] as Bytes)!
    const plain = await decryptFrame(key, chunkFrame)
    plain[0] = (plain[0]! + 1) % 256
    const mutated = await encryptFrame(key, MSG_FILE_CHUNK, 0, 1, plain)

    joinerDc.receive(hostDc.sent[0] as Bytes) // header
    joinerDc.receive(mutated) // content disagrees with the declared SHA-256
    joinerDc.receive(hostDc.sent[2] as Bytes) // completion marker

    // Receiver refuses the file, emits a failed update, acks the failure…
    await until(() => joinerDc.sent.length > 0)
    expect(receivedFiles).toEqual([])
    expect(receiveUpdates.some((u) => u.status === 'failed')).toBe(true)

    // …and the sender's matching transfer ends 'failed' too.
    pumpAck(joinerDc, hostDc)
    await until(() => sendUpdates.some((u) => u.status === 'failed'))
    const failed = sendUpdates.find((u) => u.status === 'failed')!
    expect(failed.direction).toBe('send')
    expect(failed.name).toBe('invoice.pdf')
  })

  it('silently drops chunks whose ciphertext was tampered in transit', async () => {
    const receivedFiles: { name: string; mime: string; bytes: Bytes }[] = []
    const host = await makeSession('roomFT3', key)
    const joiner = await makeSession('roomFT3', key, () => {}, { onFile: (f) => receivedFiles.push(f) })
    const { joinerDc } = await connectPair(host, joiner)

    const header = encodeFileHeader({
      id: 'cafebabe',
      name: 'doc.txt',
      mime: 'text/plain',
      size: 100,
      sha256: 'b'.repeat(64),
      totalChunks: 1,
    })
    const chunk = await encryptFrame(key, MSG_FILE_CHUNK, 0, 1, patternedBytes(100))
    chunk[chunk.length - 1]! ^= 0xff // GCM tag now fails

    joinerDc.receive(await encryptFrame(key, MSG_FILE_HEADER, 0, 1, header))
    joinerDc.receive(chunk)
    await flush()

    // No file surfaces, and no ack is emitted for the broken chunk.
    expect(receivedFiles).toEqual([])
    expect(joinerDc.sent).toHaveLength(0)
  })

  it('pauses sending above the 1 MB buffer and resumes on bufferedamountlow', async () => {
    const host = await makeSession('roomFT4', key)
    const joiner = await makeSession('roomFT4', key)
    const { hostDc } = await connectPair(host, joiner)

    hostDc.bufferedAmount = 2 * 1024 * 1024 // above the pause threshold
    const sending = host.session.sendFile({
      name: 'big.bin',
      mime: 'application/octet-stream',
      bytes: patternedBytes(1000),
    })
    let settled = false
    void sending.then(() => (settled = true), () => (settled = true))

    await flush()
    expect(settled).toBe(false) // held back by backpressure
    expect(hostDc.sent).toHaveLength(0)

    hostDc.bufferedAmount = 128 * 1024 // drained below the low-water mark
    hostDc.fire('bufferedamountlow')
    await until(() => settled)
    expect(hostDc.sent.length).toBeGreaterThan(0)
  })
})
