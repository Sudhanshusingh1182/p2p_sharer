/**
 * Short secret codes for dead drops (cross-device opening without the link).
 *
 * Scenario: a drop is created on the phone; the recipient is at a laptop with
 * no shared clipboard and no QR scanner. A 12-character code carries *both*
 * things the receiver needs — the drop id and the AES-256 key.
 *
 * Construction mirrors the room code (roomCode.ts) with a domain-separating
 * salt: PBKDF2-SHA-256 (310k iterations) expands the code into 64 bytes; the
 * first 32 become the AES-GCM key and the next 10 map onto the 10-char base62
 * drop id (same shape the server mints — ~60 bits, so a collision at creation
 * is astronomically rare and the server answers 409 if one ever happens).
 *
 * The code is a credential: whoever types it can open the drop once (burn
 * drops stay one-read). Same trust model as the share link, just typeable.
 *
 * Note the id→code mapping is one-way (PBKDF2): an attacker who observes the
 * drop id on the wire cannot recover the code or the key at feasible cost.
 */
import { generateCode, mapBase62, normalizeCode } from './roomCode'

/** Same as the server's `ID_LENGTH` in DropService. */
const DROP_ID_LENGTH = 10

/** PBKDF2 iteration count — identical on both sides; public by design. */
const PBKDF2_ITERATIONS = 310_000
/** Domain-separated from the room-code salt so the two code spaces never cross. */
const SALT = new TextEncoder().encode('p2p-drop:drop-code:v1')

/** Fresh random drop code, displayed grouped: `K7M2-QX9R-B4TZ`. */
export function generateDropCode(): string {
  return generateCode()
}

export interface DerivedDrop {
  dropId: string
  key: CryptoKey
}

/**
 * Expand a code into the drop id + decryption key. Deterministic: both sides
 * typing the same code agree on the id and can decrypt each other's blobs.
 */
export async function deriveDropFromCode(codeInput: string): Promise<DerivedDrop> {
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
    512, // 64 bytes: 32 for AES + 10 for the drop id (+ slack)
  )

  const derived = new Uint8Array(bits)
  const key = await crypto.subtle.importKey('raw', derived.slice(0, 32), { name: 'AES-GCM' }, true, [
    'encrypt',
    'decrypt',
  ])

  return { dropId: mapBase62(derived.slice(32), DROP_ID_LENGTH), key }
}
