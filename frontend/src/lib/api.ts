/**
 * Dead Drop REST client.
 *
 * The server is an untrusted relay: every request and response body is
 * opaque AES-256-GCM ciphertext. This module only moves bytes — all
 * encryption/decryption happens in `dropFormat.ts` inside the browser.
 */
import type { Bytes } from './crypto'

const API_BASE: string = import.meta.env.VITE_API_BASE ?? 'http://localhost:8080'

/** The drop is gone: expired, read (burn mode), or never existed. */
export class DropNotFoundError extends Error {
  constructor() {
    super('Dead drop not found — it may have expired or is no longer available')
    this.name = 'DropNotFoundError'
  }
}

/** The server is refusing this client's requests for a while (HTTP 429). */
export class RateLimitError extends Error {
  constructor() {
    super('Too many attempts — wait a minute and try again')
    this.name = 'RateLimitError'
  }
}

/** The server's ciphertext storage budget is exhausted (HTTP 507). */
export class StorageFullError extends Error {
  constructor() {
    super('The server is temporarily full — try again in a few minutes')
    this.name = 'StorageFullError'
  }
}

/** Map the hardening status codes (M5) to friendly errors before the generic path. */
async function toError(response: Response): Promise<Error> {
  if (response.status === 429) return new RateLimitError()
  if (response.status === 507) return new StorageFullError()
  return new Error(`Request failed (HTTP ${response.status})`)
}

export interface CreateDropInput {
  ciphertext: Bytes
  ttlSeconds: number
  burnAfterRead: boolean
  /** Client-derived drop ID (join-by-code flow); omitted → server mints one. */
  dropId?: string
}

export interface CreatedDrop {
  dropId: string
}

/** Upload ciphertext as multipart/form-data; returns the short drop ID. */
export async function createDrop(input: CreateDropInput): Promise<CreatedDrop> {
  const form = new FormData()
  form.set('file', new Blob([input.ciphertext], { type: 'application/octet-stream' }), 'drop.bin')
  form.set('ttlSeconds', String(input.ttlSeconds))
  form.set('burnAfterRead', String(input.burnAfterRead))
  if (input.dropId) form.set('dropId', input.dropId)

  const response = await fetch(`${API_BASE}/api/drops`, { method: 'POST', body: form })
  if (!response.ok) {
    throw await toError(response)
  }
  return (await response.json()) as CreatedDrop
}

export interface FetchedDrop {
  ciphertext: Bytes
  burnAfterRead: boolean
}

/**
 * Fetch a drop's ciphertext at most once per page session.
 *
 * Burn-after-read drops are destroyed by the first successful GET, so any
 * duplicate fetch would race the one real read — React StrictMode's dev
 * double-invocation of effects fires two fetches milliseconds apart, and the
 * loser turns a fresh drop into "not found". Concurrent callers share the
 * same in-flight promise; failures are evicted so a later mount can retry.
 */
const inflightDrops = new Map<string, Promise<FetchedDrop>>()

export function fetchDropOnce(dropId: string): Promise<FetchedDrop> {
  const existing = inflightDrops.get(dropId)
  if (existing) return existing
  const pending = fetchDrop(dropId).catch((error: unknown) => {
    inflightDrops.delete(dropId)
    throw error
  })
  inflightDrops.set(dropId, pending)
  return pending
}

/**
 * Fetch a drop's ciphertext. Note that for burn-after-read drops this is the
 * one and only successful read — the server destroys the payload immediately.
 *
 * Prefer {@link fetchDropOnce} from UI code.
 */
export async function fetchDrop(dropId: string): Promise<FetchedDrop> {
  const response = await fetch(`${API_BASE}/api/drops/${encodeURIComponent(dropId)}`)
  if (response.status === 404) {
    throw new DropNotFoundError()
  }
  if (!response.ok) {
    throw await toError(response)
  }
  const ciphertext = new Uint8Array(await response.arrayBuffer())
  return {
    ciphertext,
    burnAfterRead: response.headers.get('X-Burn-After-Read') === 'true',
  }
}
