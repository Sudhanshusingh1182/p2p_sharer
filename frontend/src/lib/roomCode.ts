/**
 * Short secret codes for cross-device room joining (Live P2P).
 *
 * Scenario: the host is on a phone, the peer is on a laptop — no shared
 * clipboard, no QR scanner. A 12-character code is easy to read off one
 * screen and type on the other, so it must carry *everything* a peer needs:
 * the room id and the AES-256 session key.
 *
 * Construction: PBKDF2-SHA-256 (310k iterations — OWASP guidance) expands
 * the code into 64 bytes; the first 32 become the AES-GCM key and the last 6
 * map onto the 6-char base62 room id. The 32-symbol alphabet (no O/0/1/I/L)
 * gives 12 × 5 = 60 bits of entropy per code — and PBKDF2 makes each guess
 * expensive, so an attacker who sees a room id on the signaling wire still
 * cannot recover the key at feasible cost.
 *
 * The code is a credential: whoever types it joins the room. Same trust
 * model as the share link, just typeable.
 */

/** 32 symbols, 5 bits each — ambiguous glyphs (O/0/1/I/L) removed. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
/** Number of characters in every share code (room and drop) — the OTP box count. */
export const CODE_LENGTH = 12

/** Must match the room-id alphabet in `webrtc.ts` (base62 → valid /p2p/ route). */
const ROOM_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const ROOM_ID_LENGTH = 6

/** PBKDF2 iteration count — same cost on both sides; public by design. */
const PBKDF2_ITERATIONS = 310_000
/** Fixed salt: both peers derive from the same code, so the salt cannot vary. */
const SALT = new TextEncoder().encode('p2p-drop:room-code:v1')

export const CODE_PATTERN = /^[A-Z0-9]{12}$/

/** Fresh random code, displayed grouped: `K7M2-QX9R-B4TZ`. */
export function generateCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH))
  let code = ''
  for (const b of bytes) {
    code += CODE_ALPHABET[b % CODE_ALPHABET.length]
  }
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`
}

/** Map raw bytes onto `length` base62 characters (used for derived IDs). */
export function mapBase62(bytes: Uint8Array, length: number): string {
  let out = ''
  for (let i = 0; i < length; i++) {
    out += ROOM_ALPHABET[bytes[i]! % ROOM_ALPHABET.length]
  }
  return out
}

/**
 * Accept whatever the user typed (lowercase, spaces, hyphens, paste from a
 * message) and return the canonical 12-char code. Throws with a friendly
 * message when it cannot be a code — callers surface it verbatim in the UI.
 */
export function normalizeCode(input: string): string {
  const stripped = input.toUpperCase().replace(/[^A-Z0-9]/g, '')
  if (stripped.length < CODE_LENGTH) {
    throw new Error(`The code is ${CODE_LENGTH} characters — ${CODE_LENGTH - stripped.length} missing`)
  }
  if (stripped.length > CODE_LENGTH) {
    throw new Error(`The code is only ${CODE_LENGTH} characters — check for extra characters`)
  }
  for (const ch of stripped) {
    if (!CODE_ALPHABET.includes(ch)) {
      throw new Error('Codes use A–Z and 2–9 only — no O, 0, 1, I or L')
    }
  }
  return stripped
}

export interface DerivedRoom {
  roomId: string
  key: CryptoKey
}

/**
 * Expand a code into the room id + session key. Deterministic: both peers
 * typing the same code land in the same room with the same key.
 */
export async function deriveRoomFromCode(codeInput: string): Promise<DerivedRoom> {
  const code = normalizeCode(codeInput)

  const baseKey = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(code),
    'PBKDF2',
    false,
    ['deriveBits'],
  )
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: SALT, iterations: PBKDF2_ITERATIONS },
    baseKey,
    512, // 64 bytes: 32 for AES + 6 for the room id (+ slack)
  )

  const derived = new Uint8Array(bits)
  const key = await crypto.subtle.importKey('raw', derived.slice(0, 32), { name: 'AES-GCM' }, true, [
    'encrypt',
    'decrypt',
  ])

  return { roomId: mapBase62(derived.slice(32), ROOM_ID_LENGTH), key }
}
