# Signal — LLM & AI News Aggregator

**Signal** is an editorial news aggregator for LLM and AI coverage: models, research, open source, policy, industry, and tools.

## ✨ New Features

- **Keyboard Navigation**: `j/k` to navigate stories, `/` to focus search
- **Accessibility**: Skip links, ARIA labels, improved focus management
- **Cross-Tab Sync**: Bookmarks and user-managed feeds sync across browser tabs
- **Per-Feed Status**: Each feed in the settings panel shows a live ok / error / off chip
- **RSS Feeds**: Automated ingestion from AI news sources
- **User-managed feeds**: add, toggle, rename, and remove your own RSS/Atom feeds (gear button in the header)
- **Type Safety**: Improved TypeScript types and readonly data structures
- **Tests**: Vitest setup with coverage for news utilities
- **Documentation**: Contributing guide and code style documentation

## TanStack Start app (`main`)

Full stack on `main`:

- React 19 + TanStack Start / Router
- Vite + Tailwind v4
- zustand bookmarks (localStorage)
- ~30 seeded stories in `src/data/news.ts`
- Routes: `/`, `/story/$id`
- Dark editorial UI (Newsreader + IBM Plex Sans, ink neutrals + amber accent)

### Scripts

```bash
npm install
npm run dev                # 0.0.0.0:8080
npm run build
npm run typecheck
npm run generate:seo       # regenerate public/sitemap.xml + public/robots.txt
npm run generate:seo:check # verify committed SEO files have not drifted
```

### Layout

```
src/
  components/   Header, FeaturedStory, StoryCard, TopicFilters, Footer
  data/news.ts  Seeded stories + filters
  lib/store.ts  Bookmarks (zustand + persist)
  lib/time.ts   Relative timestamps
  routes/       __root, index, story.$id
```

## Deployment

Signal is a **TanStack Start SSR** application, not a static SPA.

- `npm run build` compiles the app with Vite and Nitro using the `vercel` preset (`vite.config.ts`), producing a Vercel Build Output bundle in `.vercel/output` deployable to Vercel.
- Live RSS/Atom ingestion runs server-side via the `fetchFeedXml` server function (`src/lib/feed-proxy.ts` → `src/lib/feed-proxy.server.ts`) to bypass browser CORS and enforce the SSRF URL guard, so a static GitHub Pages deployment is not viable.

## Design

Cool ink neutrals, single amber accent, magazine density, hairline dividers, strong type hierarchy. Not purple AI gradient slop.

## SEO

Per-route `<title>`, Open Graph, Twitter Card, and canonical link metadata are built from a single source of truth in `src/lib/seo.ts`. `SITE_ORIGIN` is currently set to the retired GitHub Pages URL (`https://billyx86.github.io/signal-llm-news`) and must be re-pointed at the real deploy origin once one exists.

Crawler artefacts (`public/sitemap.xml` and `public/robots.txt`) are committed in `public/` and generated from `buildSitemapXml(stories)` / `buildRobotsTxt()` (`src/lib/seo.ts`) and the seeded archive (`src/data/news.ts`):

- `npm run generate:seo` — regenerates `public/sitemap.xml` and `public/robots.txt` in place.
- `npm run generate:seo:check` — diffs the committed files against fresh builds and exits `1` on any drift (the same check also runs inside `npm test` via `src/__tests__/seo-assets.test.ts`).

Whenever `SITE_ORIGIN`, the SEO builders in `src/lib/seo.ts`, or the seeded story archive in `src/data/news.ts` changes, run `npm run generate:seo` and commit both updated files. Both scripts execute `scripts/generate-seo.ts` by shelling out to `vite-node` (already installed as a transitive dependency of `vitest`, so no extra dependencies are required).

---

## RSS Integration & Ingestion API

Signal ingests live news from a small set of curated upstream RSS/Atom feeds and
merges them with the seeded archive. The whole pipeline lives in
`src/lib/rss.ts` (fetch + parse) and `src/lib/feed.ts` (store + polling), and is
unit-tested in `src/__tests__/rss.test.ts` and `src/__tests__/feed.test.ts`.
A full API reference with copy-paste examples is in [`docs/rss-api.md`](docs/rss-api.md).

### How it works

1. **Polling** — while the tab is visible, the live feed auto-refreshes every
   **5 minutes** (background tabs pause polling). A manual **Sync** button in
   the header triggers an immediate refresh.
2. **Fetch** — every enabled feed is fetched in parallel; one dead feed degrades
   gracefully and never blocks the others. Each fetch is also bounded by a
   per-feed timeout (default **15 s**, `DEFAULT_FEED_TIMEOUT_MS`) so a feed
   that connects but never responds is dropped as a failure instead of stalling
   the whole refresh. In the browser, fetches are routed through a
   **server-side proxy** (`src/lib/feed-proxy.ts` → `feed-proxy.server.ts`) so
   feeds without permissive CORS headers still load; the proxy accepts built-in
   `RSS_FEEDS` URLs plus any user feed URL that passes the SSRF-safe guard
   (see the note below). Outside a browser
   (SSR, unit tests) it falls back to a direct `fetch`.
3. **Parse** — each feed is normalised to `RSSItem[]`, handling RSS 2.0
   `<item>` and Atom `<entry>`, `<![CDATA[…]]>` sections, and HTML entities.
4. **Merge** — live items are prepended to the seeded archive, de-duplicated by
   id, and sorted by `publishedAt` descending. Bookmarks live in a separate
   persisted store, so refreshes never touch them.

### `RSS_FEEDS` configuration

`RSS_FEEDS` is the single source of truth for which feeds are polled. Each
entry is an `RSSFeedConfig`:

```ts
import { RSS_FEEDS, type RSSFeedConfig } from '@/lib/rss'

const RSS_FEEDS: RSSFeedConfig[] = [
  {
    name: 'OpenAI Blog',              // shown as the item `source`
    url: 'https://openai.com/blog/rss.xml',
    enabled: true,                    // false = skipped without removal
    category: 'Models',               // → editorial Topic (see below)
  },
  // …
]
```

| Field      | Type      | Notes                                                                 |
| ---------- | --------- | --------------------------------------------------------------------- |
| `name`     | `string`  | Human label; attached to every item from this feed as `source`.        |
| `url`      | `string`  | The RSS 2.0 or Atom feed URL.                                          |
| `enabled`  | `boolean` | Toggle a feed in/out of the rotation without deleting it.              |
| `category` | `string?` | Mapped to an editorial `Topic` via `categoryToTopic`. Unknown values fall back to `'Industry'`. |

### Adding a custom feed

To ingest a new source, append to `RSS_FEEDS` (or pass your own array to
`fetchAllFeeds`):

```ts
import { fetchAllFeeds } from '@/lib/rss'

const myFeeds = [
  ...RSS_FEEDS,
  {
    name: 'My Blog',
    url: 'https://myblog.example.com/feed.xml',
    enabled: true,
    category: 'Industry', // any Topic; 'Industry' if unsure
  },
]

const { items, succeeded, failed } = await fetchAllFeeds(myFeeds)
// items: RSSItem[] (union of all successful feeds)
// succeeded / failed: per-feed counts, ready to surface to the user
```

### Core API

| Export                          | Purpose                                                            |
| ------------------------------- | ------------------------------------------------------------------ |
| `RSS_FEEDS`                     | The default feed list (`RSSFeedConfig[]`).                          |
| `parseRSS(xml, source?)`        | Parse an RSS/Atom document into `RSSItem[]`. Pure & synchronous.     |
| `fetchRSSFeed(url, source?, signal?)` | Fetch + parse a single feed; returns `RSSItem[]`, swallows failures. |
| `fetchFeedWithStatus(url, source?, signal?)` | Like `fetchRSSFeed` but reports `{ items, ok }` so callers can distinguish success from failure. |
| `fetchAllFeeds(feeds?, opts?)`  | Fetch every enabled feed in parallel; returns `FeedResult`. `opts.timeoutMs` sets the per-feed timeout (default `DEFAULT_FEED_TIMEOUT_MS`, 15 s). |
| `DEFAULT_FEED_TIMEOUT_MS`       | Per-feed abort timeout used by `fetchAllFeeds` when `opts.timeoutMs` is unset. |
| `categoryToTopic(category?)`    | Map a feed category to an editorial `Topic` (`'Industry'` fallback). |
| `extractTag(xml, tag)`          | Pull the first `<tag>` contents (CDATA + entity aware).              |
| `decodeEntities(text)` / `stripCdata(text)` | Low-level text helpers used by `extractTag`.        |

`parseRSS` is the heart of the ingestion pipeline and is intentionally pure —
feed it a raw feed string and it returns normalised items or drops the
incomplete ones (items must have both a title and a link).

### Error handling patterns

The module is built so that **a single bad feed can never break the digest**:

- **Network / HTTP errors** — `fetchFeedWithStatus` catches fetch rejections,
  non-`2xx` responses, and `AbortError`s, and returns `{ items: [], ok: false }`
  instead of throwing. `fetchRSSFeed` wraps this and returns `[]`.
- **Per-feed counting** — `fetchAllFeeds` returns `succeeded` and `failed`
  counts so the UI (the header Sync button) can show a healthy/greyed state and
  surface partial failure without a hard error.
- **Per-feed timeout** — every fetch in `fetchAllFeeds` is wrapped in an
  `AbortController` that fires after `opts.timeoutMs` (default
  `DEFAULT_FEED_TIMEOUT_MS`, 15 s). A hung feed resolves as a failure and is
  counted in `failed`, so it can never stall the parallel batch or the UI. The
  timer is cleared in a `finally` block once the fetch settles, so a fast feed
  never gets aborted late by a stray timer.
- **Parse resilience** — `parseRSS` drops items missing a title or link and
  never throws on malformed markup; unknown HTML entities are left as-is.
- **Polling guard** — `useFeedAutoRefresh` in `feed.ts` is idempotent: a
  refresh already in flight is never stacked, and polling pauses in hidden
  tabs to keep the performance impact minimal.

> 🔒 **Server-side feed proxy (CORS)** — In the browser, feed fetches are routed
> through a server function (`src/lib/feed-proxy.ts`) that fetches upstream on
> the server and returns the raw XML, so feeds without permissive CORS headers
> still load instead of silently failing. Because a `?url=` proxy is otherwise an
> SSRF vector, two gates apply (see `src/lib/feed-url-guard.ts`):
> 1. a URL that exactly matches a built-in `RSS_FEEDS` entry is trusted as-is;
> 2. any other URL (a user-added feed) is accepted only if it passes the
>    SSRF-safe guard — `http:`/`https:` with a public host (no loopback,
>    private, link-local, CGNAT, or reserved range, no `localhost`).
>
> Everything else is rejected with `403` before any DNS or network call is
> made, and the proxy fetches the guard's *normalised* URL, never the raw user
> input. Before every upstream fetch (cache miss or stale revalidation, for
> **both** built-in and user feeds), the proxy resolves the hostname via
> `resolvePublicHost` (`node:dns` `lookup(host, { all: true, family: 0 })` with
> a 5 s timeout, failing closed on any non-public IP, empty answer, timeout, or
> resolver error) and fetches via `pinnedFetch` (`src/lib/pinned-fetch.ts`),
> which pins the verified IP addresses at connect time via a per-hop `undici`
> `Agent` while preserving TLS SNI/certificate verification and validating
> every redirect hop. Fresh TTL cache hits skip DNS because the cached body
> came from a prior verified fetch.
> The proxy also keeps a short-TTL in-process cache per feed (120 s, see
> `FEED_CACHE_TTL_MS` in `feed-proxy.server.ts`) and revalidates expired
> entries with `If-None-Match` / `If-Modified-Since`, so multiple tabs or
> users polling the same feed do not each hit the upstream publisher. Since
> user feeds make the set of fetchable URLs unbounded, the cache is now capped
> at `MAX_FEED_CACHE_ENTRIES` (200) with LRU eviction.
> Outside a browser (SSR / unit tests) the pipeline uses a direct `fetch`.

### User-managed feeds (issue #16)

The gear button in the header opens the **feed settings panel**
(`src/components/FeedSettings.tsx`). Users can:

- **Add** a feed by URL (plus an optional name and category). The URL is
  validated inline by `validateFeedUrl` — rejections (bad scheme, private /
  loopback host, malformed URL, duplicate) are shown verbatim in the panel.
- **Toggle** a feed on/off, **rename** it, or **remove** it.

State lives in the persisted zustand store `useUserFeedStore`
(`src/lib/feed-store.ts`, storage key `signal-user-feeds`), so feeds survive
reloads. `UserFeed` reuses the `RSSFeedConfig` shape, and `getActiveFeeds()`
in `src/lib/feed.ts` merges the built-in `RSS_FEEDS` with enabled user feeds —
de-duplicated by normalised URL, so adding a feed that already ships with the
app does not poll it twice. Changes take effect on the next 5-minute refresh
(or the next manual Sync) without a reload.

| Export (`src/lib/feed-store.ts`) | Purpose |
| -------------------------------- | ------- |
| `useUserFeedStore`               | Persisted zustand store: `userFeeds`, `addFeed`, `removeFeed`, `toggleFeed`, `renameFeed`, `clearUserFeeds`, `hasFeed`. |
| `addFeed({ url, name?, category? })` | Validates via the guard, derives a name from the URL when omitted, rejects duplicates. Returns `{ ok, feed } \| { ok: false, reason }`. |
| `normalizeFeedKey(url)`          | Canonical URL key used for dedupe (lowercase host, default port and trailing slash dropped). |
| `nameFromFeedUrl(url)`           | Derives a display name from the host when the user gives none. |
| `validateFeedUrl(raw)` (`src/lib/feed-url-guard.ts`) | SSRF-safe validation: `http(s)` + public host only. Pure and synchronous; shared by the proxy and the settings panel. |
| `resolvePublicHost(host, opts?)` (`src/lib/feed-url-guard.ts`) | Async server-side DNS guard (issue #36): resolves all IPv4/IPv6 records with a 5 s timeout, checks every IP with the same private-range rules, and fails closed on errors/timeouts/empty answers. |
| `pinnedFetch(url, opts?)` (`src/lib/pinned-fetch.ts`) | Server-only IP-pinned HTTP fetch (issue #40): builds a per-hop `undici` `Agent` with a pinned `connect.lookup` (no second DNS lookup, TLS SNI/cert verification preserved) and validates up to 3 redirect hops with `validateFeedUrl` + `resolvePublicHost`. |
| `getActiveFeeds(userFeeds?)` (`src/lib/feed.ts`) | Built-in `RSS_FEEDS` + enabled, de-duplicated user feeds — what the pipeline fetches. |

> 🔒 **Fetch-time DNS guard, connect-time IP pinning & redirect validation (issues #36, #40)** —
> `validateFeedUrl` stays pure and synchronous so the browser settings panel
> can validate inline, while `proxyFeedXml` runs `resolvePublicHost` on the
> server before every upstream fetch (cache miss or stale revalidation, for
> both built-in and user feeds) and refuses with `403` if any resolved address
> is private/loopback/link-local/reserved or if DNS fails or times out.
>
> Upstream requests then go through `pinnedFetch` (`src/lib/pinned-fetch.ts`),
> which passes the pre-verified IP addresses into a per-hop `undici` `Agent`
> (`connect.lookup`) so TCP/TLS connects directly to the verified IP with zero
> follow-up DNS lookup — closing the check-to-connect DNS-rebinding TOCTOU
> window without weakening TLS SNI or certificate hostname verification (the
> original URL and hostname are never rewritten). Redirects are handled
> manually (`redirect: 'manual'`, up to 3 hops): each `Location` target is
> validated with `validateFeedUrl` (including embedded-credentials rejection)
> and `resolvePublicHost`, fetched with a fresh pinned `Agent`, and never
> receives forwarded custom headers (such as `If-None-Match`) or sensitive auth
> headers. Any rejected redirect fails closed with `403`.

### Cross-tab sync (issue #22)

Both persisted stores — bookmarks (`signal-bookmarks`, `src/lib/store.ts`) and
user feeds (`signal-user-feeds`, `src/lib/feed-store.ts`) — rehydrate their tab
when **another** tab writes to the same `localStorage` key. A feed added in
tab A is polled by tab B on its next refresh without a reload; removing or
disabling a feed in A stops B from fetching it. Bookmarks behave the same way.

The `storage` event fires only in *other* open documents (never in the tab
that made the write), so each listener simply applies `e.newValue` to its own
store. The listener is attached at **module scope** with an idempotency guard,
not inside `onRehydrateStorage` — zustand's `persist` invokes whatever that
option *returns* as a post-rehydration callback, so returning a cleanup
function there removed the listener the moment it was added (this was the
original bug: neither store ever actually synced). Unit tests in
`src/__tests__/feed-store-crosstab.test.ts` simulate two tabs with independent
store instances bridged by a dispatched `StorageEvent`, covering add / remove /
disable, plus ignoring writes for other keys and malformed payloads.

### Per-feed status chip (issue #23)

Every feed row in the settings panel carries a small state chip
(`src/components/FeedStatusChip.tsx`):

- **ok** (green) — the last refresh for the feed succeeded. The tooltip shows
  the item count and when it was fetched, prefixed with `stale ·` when the
  result is older than the staleness threshold.
- **error** (amber) — the last refresh failed; the chip label is the failure
  reason itself (`HTTP 404`, `timeout`, `network`, …) with details and the
  timestamp in the tooltip.
- **off** (grey) — the feed is toggled disabled; its last status is irrelevant.

The state is derived by the pure `feedChipState(feed, status, now?)` helper
from `feed.enabled` plus the most recent `FeedStatus` recorded by the refresh
pipeline (one per active feed, user feeds included — matched by normalised
URL), so no extra fetches are needed. Because it is derived, disabling then
re-enabling a feed resets it automatically: it shows `off` while disabled and
falls back to the last known ok/error the moment it is switched back on.
`FeedStatusChip` renders `data-testid="feed-status-chip"` and
`data-chip-state={state}` for the test suite.

