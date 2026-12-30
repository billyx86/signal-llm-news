import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { Agent } from 'undici'
import {
  pinnedFetch,
  createPinnedLookup,
  createPinnedDispatcher,
  setPinnedFetchImpl,
  PinnedFetchError,
  DEFAULT_MAX_REDIRECTS,
  type FetchLike,
} from '@/lib/pinned-fetch'
import {
  setHostLookup,
  DEFAULT_DNS_TIMEOUT_MS,
  type HostLookup,
} from '@/lib/feed-url-guard'

const PUBLIC_V4 = { address: '93.184.216.34', family: 4 } as const
const PUBLIC_V4_B = { address: '198.51.101.10', family: 4 } as const
const PUBLIC_V6 = {
  address: '2606:2800:220:1:248:1893:25c8:1946',
  family: 6,
} as const

let lookupMock: ReturnType<
  typeof vi.fn<Parameters<HostLookup>, ReturnType<HostLookup>>
>

beforeEach(() => {
  lookupMock = vi.fn<Parameters<HostLookup>, ReturnType<HostLookup>>(
    async () => [PUBLIC_V4],
  )
  setHostLookup(lookupMock)
})

afterEach(() => {
  setPinnedFetchImpl(null)
  setHostLookup(null)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('createPinnedLookup (connect-time IP pinning)', () => {
  it('returns all pinned addresses in { all: true } mode without invoking DNS', () => {
    const lookup = createPinnedLookup('example.com', [PUBLIC_V4, PUBLIC_V6])
    const cb = vi.fn()

    lookup('example.com', { all: true }, cb)

    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb).toHaveBeenCalledWith(null, [
      { address: PUBLIC_V4.address, family: 4 },
      { address: PUBLIC_V6.address, family: 6 },
    ])
    expect(lookupMock).not.toHaveBeenCalled()
  })

  it('returns the first pinned address in single-address mode', () => {
    const lookup = createPinnedLookup('example.com', [PUBLIC_V4, PUBLIC_V6])
    const cb = vi.fn()

    lookup('example.com', {}, cb)

    expect(cb).toHaveBeenCalledWith(null, PUBLIC_V4.address, 4)
  })

  it('filters pinned addresses by requested IP family (numeric and string)', () => {
    const lookup = createPinnedLookup('example.com', [PUBLIC_V4, PUBLIC_V6])

    const cbV6Obj = vi.fn()
    lookup('example.com', { family: 6 }, cbV6Obj)
    expect(cbV6Obj).toHaveBeenCalledWith(null, PUBLIC_V6.address, 6)

    const cbV6Num = vi.fn()
    lookup('example.com', 6, cbV6Num)
    expect(cbV6Num).toHaveBeenCalledWith(null, PUBLIC_V6.address, 6)

    const cbV6All = vi.fn()
    lookup('example.com', { all: true, family: 'IPv6' }, cbV6All)
    expect(cbV6All).toHaveBeenCalledWith(null, [
      { address: PUBLIC_V6.address, family: 6 },
    ])
  })

  it('fails closed with ENOTFOUND when requested family is unavailable', () => {
    const lookup = createPinnedLookup('example.com', [PUBLIC_V4])
    const cb = vi.fn()

    lookup('example.com', { family: 6 }, cb)

    expect(cb).toHaveBeenCalledTimes(1)
    const [err] = cb.mock.calls[0]
    expect(err).toBeInstanceOf(Error)
    expect(err.code).toBe('ENOTFOUND')
  })

  it('normalises case and trailing FQDN dot when matching the pinned hostname', () => {
    const lookup = createPinnedLookup('Example.COM.', [PUBLIC_V4])
    const cb = vi.fn()

    lookup('example.com', { all: true }, cb)

    expect(cb).toHaveBeenCalledWith(null, [
      { address: PUBLIC_V4.address, family: 4 },
    ])
  })

  it('fails closed when queried for an unexpected hostname', () => {
    const lookup = createPinnedLookup('expected.example', [PUBLIC_V4])
    const cb = vi.fn()

    lookup('other.example', { all: true }, cb)

    const [err] = cb.mock.calls[0]
    expect(err).toBeInstanceOf(Error)
    expect(err.code).toBe('ENOTFOUND')
    expect(err.message).toMatch(/unexpected hostname/i)
  })

  it('fails closed when constructed with an empty address list', () => {
    const lookup = createPinnedLookup('example.com', [])
    const cb = vi.fn()

    lookup('example.com', { all: true }, cb)

    const [err] = cb.mock.calls[0]
    expect(err).toBeInstanceOf(Error)
    expect(err.code).toBe('ENOTFOUND')
  })

  it('createPinnedDispatcher returns an undici Agent instance', async () => {
    const dispatcher = createPinnedDispatcher('example.com', [PUBLIC_V4])
    expect(dispatcher).toBeInstanceOf(Agent)
    await dispatcher.close()
  })
})

describe('pinnedFetch — initial hop pinning and resolution', () => {
  it('reuses caller-supplied pre-verified addresses without calling DNS again', async () => {
    const fetchMock = vi.fn<Parameters<FetchLike>, ReturnType<FetchLike>>(
      async () => new Response('<rss/>', { status: 200 }),
    )
    setPinnedFetchImpl(fetchMock)

    const res = await pinnedFetch('https://openai.com/blog/rss.xml', {
      addresses: [PUBLIC_V4],
    })

    expect(res.ok).toBe(true)
    expect(await res.text()).toBe('<rss/>')
    expect(lookupMock).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    // Original URL & hostname are preserved (no IP rewriting) so TLS SNI and
    // certificate verification run against the origin hostname.
    expect(fetchMock).toHaveBeenCalledWith(
      'https://openai.com/blog/rss.xml',
      expect.objectContaining({
        redirect: 'manual',
        dispatcher: expect.any(Agent),
      }),
    )
  })

  it('resolves and verifies the host internally when addresses are omitted', async () => {
    const fetchMock = vi.fn<Parameters<FetchLike>, ReturnType<FetchLike>>(
      async () => new Response('<rss/>', { status: 200 }),
    )
    setPinnedFetchImpl(fetchMock)

    const res = await pinnedFetch('https://public.example/feed.xml')

    expect(res.ok).toBe(true)
    expect(lookupMock).toHaveBeenCalledTimes(1)
    expect(lookupMock).toHaveBeenCalledWith('public.example', {
      all: true,
      family: 0,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects empty or non-public pre-verified addresses without fetching', async () => {
    const fetchMock = vi.fn<Parameters<FetchLike>, ReturnType<FetchLike>>(
      async () => new Response('secret', { status: 200 }),
    )
    setPinnedFetchImpl(fetchMock)

    await expect(
      pinnedFetch('https://public.example/feed.xml', { addresses: [] }),
    ).rejects.toMatchObject({ name: 'PinnedFetchError', kind: 'rejected' })

    await expect(
      pinnedFetch('https://public.example/feed.xml', {
        addresses: [{ address: '127.0.0.1', family: 4 }],
      }),
    ).rejects.toMatchObject({ name: 'PinnedFetchError', kind: 'rejected' })

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('fails closed on invalid URL, embedded credentials, or DNS failure without fetching', async () => {
    const fetchMock = vi.fn<Parameters<FetchLike>, ReturnType<FetchLike>>(
      async () => new Response('secret', { status: 200 }),
    )
    setPinnedFetchImpl(fetchMock)

    await expect(
      pinnedFetch('http://127.0.0.1/secret'),
    ).rejects.toMatchObject({ kind: 'rejected' })

    await expect(
      pinnedFetch('https://user:pass@public.example/feed.xml'),
    ).rejects.toMatchObject({ kind: 'rejected' })

    lookupMock.mockResolvedValueOnce([{ address: '10.0.0.1', family: 4 }])
    await expect(
      pinnedFetch('https://rebind.example/feed.xml'),
    ).rejects.toMatchObject({ kind: 'rejected' })

    lookupMock.mockRejectedValueOnce(new Error('ENOTFOUND'))
    await expect(
      pinnedFetch('https://missing.example/feed.xml'),
    ).rejects.toMatchObject({ kind: 'rejected' })

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('wraps transport errors in PinnedFetchError(fetch-failed)', async () => {
    const fetchMock = vi.fn<Parameters<FetchLike>, ReturnType<FetchLike>>(
      async () => {
        throw new TypeError('socket hang up')
      },
    )
    setPinnedFetchImpl(fetchMock)

    await expect(
      pinnedFetch('https://public.example/feed.xml', { addresses: [PUBLIC_V4] }),
    ).rejects.toMatchObject({
      name: 'PinnedFetchError',
      kind: 'fetch-failed',
      reason: 'socket hang up',
    })
  })
})

describe('pinnedFetch — per-hop redirect validation & header hygiene', () => {
  it('follows valid cross-origin redirects with a new pinned dispatcher per hop and drops caller headers after hop 0', async () => {
    lookupMock.mockResolvedValueOnce([PUBLIC_V4_B])
    const fetchMock = vi
      .fn<Parameters<FetchLike>, ReturnType<FetchLike>>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: 'https://cdn.other.example/new-feed.xml' },
        }),
      )
      .mockResolvedValueOnce(new Response('<rss>ok</rss>', { status: 200 }))
    setPinnedFetchImpl(fetchMock)

    const controller = new AbortController()
    const res = await pinnedFetch('https://origin.example/feed.xml', {
      addresses: [PUBLIC_V4],
      headers: {
        'If-None-Match': '"etag-1"',
        Authorization: 'Bearer secret-token',
        'Proxy-Authorization': 'Basic abc',
        Cookie: 'session=secret',
      },
      signal: controller.signal,
    })

    expect(res.ok).toBe(true)
    expect(await res.text()).toBe('<rss>ok</rss>')
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Hop 0: keeps If-None-Match, strips Authorization / Proxy-Authorization / Cookie.
    const [hop0Url, hop0Init] = fetchMock.mock.calls[0]
    expect(hop0Url).toBe('https://origin.example/feed.xml')
    expect(hop0Init.redirect).toBe('manual')
    expect(hop0Init.signal).toBe(controller.signal)
    expect(hop0Init.headers).toEqual({ 'If-None-Match': '"etag-1"' })

    // Hop 1: resolved DNS for the new host, built a NEW dispatcher, and sent NO custom headers.
    expect(lookupMock).toHaveBeenCalledTimes(1)
    expect(lookupMock).toHaveBeenCalledWith('cdn.other.example', {
      all: true,
      family: 0,
    })
    const [hop1Url, hop1Init] = fetchMock.mock.calls[1]
    expect(hop1Url).toBe('https://cdn.other.example/new-feed.xml')
    expect(hop1Init.redirect).toBe('manual')
    expect(hop1Init.signal).toBe(controller.signal)
    expect(hop1Init.headers).toBeUndefined()
    expect(hop1Init.dispatcher).toBeInstanceOf(Agent)
    expect(hop1Init.dispatcher).not.toBe(hop0Init.dispatcher)
  })

  it('resolves relative Location headers against the current hop URL', async () => {
    const fetchMock = vi
      .fn<Parameters<FetchLike>, ReturnType<FetchLike>>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: '/v2/rss.xml' },
        }),
      )
      .mockResolvedValueOnce(new Response('<rss>v2</rss>', { status: 200 }))
    setPinnedFetchImpl(fetchMock)

    const res = await pinnedFetch('https://origin.example/v1/rss.xml', {
      addresses: [PUBLIC_V4],
    })

    expect(res.ok).toBe(true)
    expect(await res.text()).toBe('<rss>v2</rss>')
    expect(fetchMock.mock.calls[1][0]).toBe('https://origin.example/v2/rss.xml')
  })

  it.each([
    ['loopback IPv4', 'http://127.0.0.1/admin'],
    ['cloud metadata', 'http://169.254.169.254/latest/meta-data'],
    ['RFC1918 private IP', 'http://192.168.1.10/secret'],
    ['loopback IPv6', 'http://[::1]/secret'],
    ['localhost', 'http://localhost/internal'],
    ['*.localhost', 'http://sub.localhost/internal'],
    ['file scheme', 'file:///etc/passwd'],
    ['ftp scheme', 'ftp://public.example/file'],
    ['protocol-relative private IP', '//169.254.169.254/latest/meta-data'],
    ['embedded credentials', 'https://user:pass@other.example/rss.xml'],
  ] as const)(
    'rejects a redirect to %s with PinnedFetchError(rejected) and never fetches the target',
    async (_label, location) => {
      const fetchMock = vi
        .fn<Parameters<FetchLike>, ReturnType<FetchLike>>()
        .mockResolvedValueOnce(
          new Response(null, { status: 302, headers: { location } }),
        )
      setPinnedFetchImpl(fetchMock)

      let caught: unknown
      try {
        await pinnedFetch('https://origin.example/rss.xml', {
          addresses: [PUBLIC_V4],
        })
      } catch (err) {
        caught = err
      }

      expect(caught).toBeInstanceOf(PinnedFetchError)
      expect((caught as PinnedFetchError).kind).toBe('rejected')
      // Only the initial hop ran; the blocked redirect target was never fetched.
      expect(fetchMock).toHaveBeenCalledTimes(1)
      expect(lookupMock).not.toHaveBeenCalled()
    },
  )

  it('rejects a redirect whose hostname resolves to a non-public IP without fetching it', async () => {
    lookupMock.mockResolvedValueOnce([{ address: '169.254.169.254', family: 4 }])
    const fetchMock = vi
      .fn<Parameters<FetchLike>, ReturnType<FetchLike>>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 307,
          headers: { location: 'https://rebind-hop.example/rss.xml' },
        }),
      )
    setPinnedFetchImpl(fetchMock)

    await expect(
      pinnedFetch('https://origin.example/rss.xml', { addresses: [PUBLIC_V4] }),
    ).rejects.toMatchObject({
      name: 'PinnedFetchError',
      kind: 'rejected',
      reason: expect.stringMatching(/non-public/i),
    })
    expect(lookupMock).toHaveBeenCalledWith('rebind-hop.example', {
      all: true,
      family: 0,
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects a redirect when hop DNS resolution times out', async () => {
    vi.useFakeTimers()
    lookupMock.mockImplementationOnce(() => new Promise(() => {}))
    const fetchMock = vi
      .fn<Parameters<FetchLike>, ReturnType<FetchLike>>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://slow-dns.example/rss.xml' },
        }),
      )
    setPinnedFetchImpl(fetchMock)

    const pending = pinnedFetch('https://origin.example/rss.xml', {
      addresses: [PUBLIC_V4],
    })
    // Prevent unhandled rejection warning while fake timers advance.
    const assertion = expect(pending).rejects.toMatchObject({
      name: 'PinnedFetchError',
      kind: 'rejected',
      reason: expect.stringMatching(/timed out/i),
    })
    await vi.advanceTimersByTimeAsync(DEFAULT_DNS_TIMEOUT_MS + 1)
    await assertion
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('follows up to DEFAULT_MAX_REDIRECTS (3) hops and rejects on the 4th redirect', async () => {
    expect(DEFAULT_MAX_REDIRECTS).toBe(3)

    // Exactly 3 redirects -> 4th response is 200: succeeds.
    const fetchOk = vi
      .fn<Parameters<FetchLike>, ReturnType<FetchLike>>()
      .mockResolvedValueOnce(
        new Response(null, { status: 301, headers: { location: 'https://h1.example/a' } }),
      )
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://h2.example/b' } }),
      )
      .mockResolvedValueOnce(
        new Response(null, { status: 308, headers: { location: 'https://h3.example/c' } }),
      )
      .mockResolvedValueOnce(new Response('<rss>final</rss>', { status: 200 }))
    setPinnedFetchImpl(fetchOk)

    const okRes = await pinnedFetch('https://h0.example/start', {
      addresses: [PUBLIC_V4],
    })
    expect(okRes.ok).toBe(true)
    expect(await okRes.text()).toBe('<rss>final</rss>')
    expect(fetchOk).toHaveBeenCalledTimes(4)

    // 4th redirect -> exceeds limit of 3: throws redirect-limit.
    const fetchLoop = vi
      .fn<Parameters<FetchLike>, ReturnType<FetchLike>>()
      .mockImplementation(async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://loop.example/next' },
        }),
      )
    setPinnedFetchImpl(fetchLoop)

    await expect(
      pinnedFetch('https://loop.example/start', { addresses: [PUBLIC_V4] }),
    ).rejects.toMatchObject({
      name: 'PinnedFetchError',
      kind: 'redirect-limit',
    })
    // Initial hop + 3 allowed hops = 4 calls total; 4th redirect is not followed.
    expect(fetchLoop).toHaveBeenCalledTimes(4)
  })

  it('returns 304 Not Modified and Location-less 302 directly without redirecting', async () => {
    const fetchMock = vi
      .fn<Parameters<FetchLike>, ReturnType<FetchLike>>()
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(new Response('no location', { status: 302 }))
    setPinnedFetchImpl(fetchMock)

    const res304 = await pinnedFetch('https://origin.example/rss.xml', {
      addresses: [PUBLIC_V4],
    })
    expect(res304.status).toBe(304)

    const res302 = await pinnedFetch('https://origin.example/rss.xml', {
      addresses: [PUBLIC_V4],
    })
    expect(res302.status).toBe(302)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})
