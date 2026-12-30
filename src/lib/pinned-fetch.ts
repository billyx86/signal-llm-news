/**
 * Server-only IP-pinned HTTP fetch with per-hop redirect validation (issue #40).
 *
 * Closes the fetch-time DNS TOCTOU window in `feed-proxy.server.ts`:
 *
 * 1. Resolves and verifies the target host's IP addresses via
 *    {@link resolvePublicHost} (or reuses the pre-verified `addresses` list
 *    passed by the caller after checking it is non-empty and public).
 * 2. Builds a per-hop `undici` {@link Agent} with a custom `connect.lookup`
 *    function that returns **only** the verified IP addresses — no second DNS
 *    lookup is ever performed at socket-connect time.
 * 3. Keeps the original URL and hostname untouched so `undici` / Node TLS
 *    performs standard SNI and certificate hostname verification against the
 *    origin hostname (TLS security is never weakened).
 * 4. Calls `undici`'s `fetch` with `redirect: 'manual'` and validates every
 *    redirect hop (`301`/`302`/`303`/`307`/`308`) with {@link validateFeedUrl},
 *    embedded-credentials rejection, and {@link resolvePublicHost}, constructing
 *    a fresh pinned {@link Agent} per hop up to `maxRedirects` (default 3).
 * 5. Never leaks `Authorization`/`Proxy-Authorization`/`Cookie` headers, and
 *    only sends caller headers (such as `If-None-Match` / `If-Modified-Since`)
 *    on the initial hop — never forwarding them across redirects.
 *
 * This module imports `undici` and is **server-only** — it must only be
 * imported from `*.server.*` modules and server tests.
 */
import type { LookupAddress, LookupOptions } from 'node:dns'
import { Agent, fetch as undiciFetch, type Dispatcher } from 'undici'
import {
  isPublicIp,
  resolvePublicHost,
  validateFeedUrl,
  type ResolvedAddress,
} from '@/lib/feed-url-guard'

/** Default maximum number of HTTP redirect hops followed by {@link pinnedFetch}. */
export const DEFAULT_MAX_REDIRECTS = 3

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/** Headers that must never be forwarded upstream by the feed proxy. */
const FORBIDDEN_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
])

/** Error classification for {@link PinnedFetchError}. */
export type PinnedFetchErrorKind = 'rejected' | 'redirect-limit' | 'fetch-failed'

/**
 * Tagged error thrown by {@link pinnedFetch} so callers (such as
 * `feed-proxy.server.ts`) can distinguish SSRF/policy rejections (`403`) from
 * redirect-limit or upstream transport failures (`502`).
 */
export class PinnedFetchError extends Error {
  readonly kind: PinnedFetchErrorKind
  readonly reason: string

  constructor(
    kind: PinnedFetchErrorKind,
    reason: string,
    options?: { cause?: unknown },
  ) {
    super(reason, options)
    this.name = 'PinnedFetchError'
    this.kind = kind
    this.reason = reason
  }
}

/** Minimal Response surface returned by {@link pinnedFetch} and accepted by test stubs. */
export interface PinnedFetchResponse {
  readonly ok: boolean
  readonly status: number
  readonly headers: {
    get(name: string): string | null
  }
  text(): Promise<string>
  readonly body?: { cancel(): Promise<unknown> } | null
}

/** Request options passed to the underlying fetch implementation for a single hop. */
export interface PinnedFetchInit {
  readonly headers?: Record<string, string>
  readonly redirect: 'manual'
  readonly signal?: AbortSignal
  readonly dispatcher: Dispatcher
}

/** Signature of the inner fetch transport (defaults to `undici`'s `fetch`). */
export type FetchLike = (
  input: string,
  init: PinnedFetchInit,
) => Promise<PinnedFetchResponse>

/** Options for {@link pinnedFetch}. */
export interface PinnedFetchOptions {
  /**
   * Pre-verified public IP addresses for the initial hop (e.g. from
   * {@link resolvePublicHost}). When provided, reused directly without an
   * extra DNS lookup; otherwise resolved and verified internally.
   */
  readonly addresses?: readonly ResolvedAddress[]
  /**
   * Optional request headers for the initial hop only (not forwarded on
   * redirects; sensitive auth/cookie headers are always stripped).
   */
  readonly headers?: Record<string, string>
  /** AbortSignal propagated to every hop (e.g. `AbortSignal.timeout(...)`). */
  readonly signal?: AbortSignal
  /** Maximum redirect hops to follow (default {@link DEFAULT_MAX_REDIRECTS}). */
  readonly maxRedirects?: number
  /** Optional DNS lookup timeout in ms forwarded to {@link resolvePublicHost}. */
  readonly dnsTimeoutMs?: number
}

/** Node `net.connect` / `tls.connect` custom lookup callback signature. */
export type PinnedLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void

/** Node `net.connect` / `tls.connect` custom lookup function signature. */
export type PinnedLookupFn = (
  hostname: string,
  options: LookupOptions | number | undefined,
  callback: PinnedLookupCallback,
) => void

function defaultPinnedFetchImpl(
  input: string,
  init: PinnedFetchInit,
): Promise<PinnedFetchResponse> {
  return undiciFetch(input, {
    redirect: init.redirect,
    dispatcher: init.dispatcher,
    ...(init.headers ? { headers: init.headers } : {}),
    ...(init.signal ? { signal: init.signal } : {}),
  })
}

let activeFetchImpl: FetchLike = defaultPinnedFetchImpl

/**
 * Replace the inner fetch implementation used by {@link pinnedFetch}.
 * Intended as an offline test seam; pass `null` to restore `undici`'s `fetch`.
 */
export function setPinnedFetchImpl(impl: FetchLike | null): void {
  activeFetchImpl = impl ?? defaultPinnedFetchImpl
}

function normalizeHostname(host: string): string {
  let h = host.trim().toLowerCase()
  if (h.length > 1 && h.endsWith('.')) h = h.slice(0, -1)
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1)
  return h
}

function parseRequestedFamily(
  options: LookupOptions | number | undefined,
): 0 | 4 | 6 {
  if (options === 4) return 4
  if (options === 6) return 6
  if (typeof options === 'object' && options !== null) {
    if (options.family === 4 || options.family === 'IPv4') return 4
    if (options.family === 6 || options.family === 'IPv6') return 6
  }
  return 0
}

function makeLookupError(message: string, code: string): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException
  err.code = code
  return err
}

/**
 * Build a `connect.lookup` function pinned to `expectedHost` and the already-
 * verified `addresses` list. Never invokes system DNS.
 *
 * Supports both Node's `{ all: true }` mode (used by Happy Eyeballs /
 * `autoSelectFamily`) and single-address mode, and fails closed if called for
 * a mismatched hostname or an unavailable address family.
 */
export function createPinnedLookup(
  expectedHost: string,
  addresses: readonly ResolvedAddress[],
): PinnedLookupFn {
  const expectedNormalized = normalizeHostname(expectedHost)
  const pinned: readonly LookupAddress[] = addresses.map((a) => ({
    address: a.address,
    family: a.family,
  }))

  return (hostname, options, callback) => {
    if (pinned.length === 0) {
      callback(
        makeLookupError('No pinned addresses available.', 'ENOTFOUND'),
        '',
      )
      return
    }

    if (normalizeHostname(hostname) !== expectedNormalized) {
      callback(
        makeLookupError(
          `Pinned lookup rejected unexpected hostname: ${hostname}`,
          'ENOTFOUND',
        ),
        '',
      )
      return
    }

    const requestedFamily = parseRequestedFamily(options)
    const candidates =
      requestedFamily === 4 || requestedFamily === 6
        ? pinned.filter((a) => a.family === requestedFamily)
        : pinned

    if (candidates.length === 0) {
      callback(
        makeLookupError(
          `No pinned IPv${requestedFamily} address available for ${expectedNormalized}.`,
          'ENOTFOUND',
        ),
        '',
      )
      return
    }

    const wantsAll =
      typeof options === 'object' && options !== null && Boolean(options.all)
    if (wantsAll) {
      callback(
        null,
        candidates.map((a) => ({ address: a.address, family: a.family })),
      )
      return
    }

    const first = candidates[0]
    callback(null, first.address, first.family)
  }
}

/**
 * Build a single-origin `undici` {@link Agent} whose socket connector uses
 * {@link createPinnedLookup} so TCP/TLS connects directly to the verified IP
 * while keeping the original hostname for HTTP `Host`, TLS SNI, and
 * certificate verification.
 */
export function createPinnedDispatcher(
  expectedHost: string,
  addresses: readonly ResolvedAddress[],
): Agent {
  const lookup = createPinnedLookup(expectedHost, addresses)
  return new Agent({
    maxOrigins: 1,
    connect: { lookup },
  })
}

function sanitizeInitialHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined
  const out: Record<string, string> = {}
  let count = 0
  for (const [key, value] of Object.entries(headers)) {
    if (FORBIDDEN_HEADERS.has(key.toLowerCase())) continue
    out[key] = value
    count += 1
  }
  return count > 0 ? out : undefined
}

function assertValidPreverifiedAddresses(
  addresses: readonly ResolvedAddress[],
): readonly ResolvedAddress[] {
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new PinnedFetchError('rejected', 'Host resolved to no addresses.')
  }
  for (const record of addresses) {
    if (
      !record ||
      typeof record.address !== 'string' ||
      !isPublicIp(record.address) ||
      (record.family !== 4 && record.family !== 6)
    ) {
      throw new PinnedFetchError(
        'rejected',
        'Host resolved to a non-public address.',
      )
    }
  }
  return addresses
}

function parseAndCheckUrl(raw: string, context: 'initial' | 'redirect'): URL {
  const validation = validateFeedUrl(raw)
  if (!validation.ok) {
    throw new PinnedFetchError(
      'rejected',
      context === 'redirect'
        ? `Redirect target rejected: ${validation.reason}`
        : validation.reason,
    )
  }
  let parsed: URL
  try {
    parsed = new URL(validation.url)
  } catch {
    throw new PinnedFetchError(
      'rejected',
      context === 'redirect'
        ? 'Redirect target is not a valid URL.'
        : 'Invalid feed URL.',
    )
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new PinnedFetchError(
      'rejected',
      context === 'redirect'
        ? 'Redirect target must not contain embedded credentials.'
        : 'Feed URL must not contain embedded credentials.',
    )
  }
  return parsed
}

/**
 * Fetch `url` with connect-time IP pinning and per-hop redirect validation
 * (issue #40).
 *
 * - Reuses `opts.addresses` for hop 0 when provided; otherwise runs
 *   {@link validateFeedUrl} + {@link resolvePublicHost} (failing closed with
 *   `PinnedFetchError('rejected', ...)`).
 * - Creates a fresh pinned `undici` {@link Agent} per hop so TLS SNI and
 *   certificate verification remain intact against the original hostname.
 * - Follows at most `opts.maxRedirects` (default 3) HTTP redirects, validating
 *   each hop's `Location` URL and re-resolving DNS before connecting.
 * - Strips sensitive auth/cookie headers and never forwards caller headers
 *   across redirect hops.
 */
export async function pinnedFetch(
  url: string,
  opts: PinnedFetchOptions = {},
): Promise<PinnedFetchResponse> {
  const maxRedirects =
    opts.maxRedirects !== undefined &&
    Number.isInteger(opts.maxRedirects) &&
    opts.maxRedirects >= 0
      ? opts.maxRedirects
      : DEFAULT_MAX_REDIRECTS

  const dnsOpts =
    opts.dnsTimeoutMs !== undefined
      ? { timeoutMs: opts.dnsTimeoutMs }
      : undefined

  let currentUrl: URL
  let currentAddresses: readonly ResolvedAddress[]

  if (opts.addresses !== undefined) {
    try {
      currentUrl = new URL(url)
    } catch {
      throw new PinnedFetchError('rejected', 'Invalid feed URL.')
    }
    if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
      throw new PinnedFetchError(
        'rejected',
        'Only http:// and https:// feeds are supported.',
      )
    }
    if (currentUrl.username !== '' || currentUrl.password !== '') {
      throw new PinnedFetchError(
        'rejected',
        'Feed URL must not contain embedded credentials.',
      )
    }
    currentAddresses = assertValidPreverifiedAddresses(opts.addresses)
  } else {
    currentUrl = parseAndCheckUrl(url, 'initial')
    const resolution = await resolvePublicHost(currentUrl.hostname, dnsOpts)
    if (!resolution.ok) {
      throw new PinnedFetchError('rejected', resolution.reason)
    }
    currentAddresses = resolution.addresses
  }

  const initialHeaders = sanitizeInitialHeaders(opts.headers)

  for (let hop = 0; ; hop++) {
    const dispatcher = createPinnedDispatcher(
      currentUrl.hostname,
      currentAddresses,
    )

    let response: PinnedFetchResponse
    try {
      response = await activeFetchImpl(currentUrl.href, {
        redirect: 'manual',
        dispatcher,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(hop === 0 && initialHeaders ? { headers: initialHeaders } : {}),
      })
    } catch (err) {
      void dispatcher.close().catch(() => {})
      throw new PinnedFetchError(
        'fetch-failed',
        err instanceof Error ? err.message : 'Upstream fetch failed.',
        { cause: err },
      )
    }

    if (!REDIRECT_STATUSES.has(response.status)) {
      // Gracefully close the per-hop Agent once the returned response body
      // finishes streaming so keep-alive sockets do not linger.
      void dispatcher.close().catch(() => {})
      return response
    }

    const location = response.headers.get('location')
    if (location === null || location.trim() === '') {
      // Redirect status without a Location header — do not follow anything.
      void dispatcher.close().catch(() => {})
      return response
    }

    // Drain/cancel the redirect body and close this hop's dispatcher before
    // moving on to the next hop.
    await response.body?.cancel().catch(() => {})
    await dispatcher.close().catch(() => {})

    if (hop >= maxRedirects) {
      throw new PinnedFetchError(
        'redirect-limit',
        `Too many redirects (exceeded limit of ${maxRedirects}).`,
      )
    }

    let resolvedLocation: string
    try {
      resolvedLocation = new URL(location, currentUrl).href
    } catch {
      throw new PinnedFetchError(
        'rejected',
        'Redirect target is not a valid URL.',
      )
    }

    if (opts.signal?.aborted) {
      throw new PinnedFetchError('fetch-failed', 'Request aborted.', {
        cause: opts.signal.reason,
      })
    }

    const nextUrl = parseAndCheckUrl(resolvedLocation, 'redirect')
    const nextResolution = await resolvePublicHost(nextUrl.hostname, dnsOpts)
    if (!nextResolution.ok) {
      throw new PinnedFetchError('rejected', nextResolution.reason)
    }

    currentUrl = nextUrl
    currentAddresses = nextResolution.addresses
  }
}
