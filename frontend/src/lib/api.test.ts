import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDrop, DropNotFoundError, fetchDrop, fetchDropOnce, RateLimitError, StorageFullError } from './api'
import type { Bytes } from './crypto'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('dead drop REST client', () => {
  it('uploads ciphertext as multipart with TTL and burn flag', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit = {}) =>
        new Response('{"dropId":"AbC123XyZ9"}', {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const ciphertext = new Uint8Array([1, 2, 3]) as Bytes
    const result = await createDrop({ ciphertext, ttlSeconds: 1800, burnAfterRead: true })

    expect(result.dropId).toBe('AbC123XyZ9')
    expect(fetchMock).toHaveBeenCalledOnce()

    const [url, init = {}] = fetchMock.mock.calls[0]!
    expect(url).toContain('/api/drops')
    expect(init.method).toBe('POST')

    const form = init.body as FormData
    expect(form.get('ttlSeconds')).toBe('1800')
    expect(form.get('burnAfterRead')).toBe('true')
    const file = form.get('file')
    expect(file).toBeInstanceOf(Blob)
    expect((file as Blob).size).toBe(3)
  })

  it('fetches ciphertext bytes and the burn flag', async () => {
    const bytes = new Uint8Array([9, 8, 7])
    const fetchMock = vi.fn(
      async (_url: string, _init: RequestInit = {}) =>
        new Response(bytes, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Burn-After-Read': 'true',
          },
        }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const drop = await fetchDrop('AbC123XyZ9')

    expect(drop.ciphertext).toEqual(bytes)
    expect(drop.burnAfterRead).toBe(true)
    expect(fetchMock.mock.calls[0]![0]).toContain('/api/drops/AbC123XyZ9')
  })

  it('reports burnAfterRead=false when the header says so', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (_url: string, _init: RequestInit = {}) =>
          new Response(new Uint8Array([1]), {
            status: 200,
            headers: { 'X-Burn-After-Read': 'false' },
          }),
      ),
    )

    const drop = await fetchDrop('normal')
    expect(drop.burnAfterRead).toBe(false)
  })

  it('throws DropNotFoundError on 404', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, _init: RequestInit = {}) => new Response(null, { status: 404 })),
    )

    await expect(fetchDrop('gone')).rejects.toBeInstanceOf(DropNotFoundError)
  })

  it('throws a descriptive error on other HTTP failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, _init: RequestInit = {}) => new Response(null, { status: 500 })),
    )

    await expect(fetchDrop('broken')).rejects.toThrow(/HTTP 500/)
  })

  it('maps 429 to a friendly RateLimitError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, _init: RequestInit = {}) => new Response(null, { status: 429 })),
    )

    await expect(createDrop({ ciphertext: new Uint8Array([1]) as Bytes, ttlSeconds: 600, burnAfterRead: false }))
      .rejects.toBeInstanceOf(RateLimitError)
    await expect(fetchDrop('limited')).rejects.toBeInstanceOf(RateLimitError)
    await expect(fetchDrop('limited')).rejects.toThrow(/wait a minute/i)
  })

  it('maps 507 to a friendly StorageFullError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, _init: RequestInit = {}) => new Response(null, { status: 507 })),
    )

    await expect(createDrop({ ciphertext: new Uint8Array([1]) as Bytes, ttlSeconds: 600, burnAfterRead: false }))
      .rejects.toBeInstanceOf(StorageFullError)
    await expect(fetchDrop('full')).rejects.toBeInstanceOf(StorageFullError)
  })

  it('fetchDropOnce shares one request across concurrent callers', async () => {
    let resolve!: (r: Response) => void
    const fetchMock = vi.fn(
      (_url: string, _init: RequestInit = {}) =>
        new Promise<Response>((r) => {
          resolve = r
        }),
    )
    vi.stubGlobal('fetch', fetchMock)

    // Two callers = StrictMode's double effect mounting the receiver.
    const a = fetchDropOnce('burn-once')
    const b = fetchDropOnce('burn-once')
    resolve(
      new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'X-Burn-After-Read': 'true' },
      }),
    )

    const [ra, rb] = await Promise.all([a, b])
    expect(fetchMock).toHaveBeenCalledOnce() // the drop was read exactly once
    expect(ra.ciphertext).toEqual(rb.ciphertext)
    expect(ra.burnAfterRead).toBe(true)
  })
})
