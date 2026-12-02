/* eslint-disable no-restricted-globals */
/**
 * ===========================================================================
 * TaskTick service worker — hand-written, no build step, no Workbox
 * ===========================================================================
 *
 * Shipped as a static file from `public/sw.js`. `next.config.ts` serves it with
 * `Cache-Control: no-cache, no-store, must-revalidate` and
 * `Service-Worker-Allowed: /`, so the browser always re-reads this file and the
 * worker is allowed to control the whole origin.
 *
 * The offline model follows the platform reality, not the wishful one:
 * iOS Safari has no Background Sync and evicts workers/caches aggressively, so
 * the strategy is "serve the app shell immediately, then let the *client*
 * reconcile its mutations". Nothing is ever queued in here — a queued write
 * would be silently lost the moment iOS reclaims the worker.
 *
 * ---------------------------------------------------------------------------
 * Runtime strategy — one explicit rule per resource class
 * ---------------------------------------------------------------------------
 *
 *   navigations (request.mode === 'navigate')
 *       cache-first when this session already has a document for the SAME URL,
 *       with the network refresh handed to `event.waitUntil`; otherwise the
 *       network, bounded by `NAVIGATION_TIMEOUT_MS`, then the precached app
 *       shell (`/`), then `/offline`. `event.preloadResponse` (navigation
 *       preload) is preferred over a second fetch so the request is not
 *       serialised behind worker startup. The
 *       exact-URL rule is the whole
 *       safety argument: a Next.js App Router document carries the RSC payload
 *       for one specific route, so a cached document may only ever be served at
 *       the URL it was stored for. That is also why the previous version cached
 *       no documents at all and redirected every offline navigation to
 *       `/offline` — which meant an offline RELOAD of a screen the user was
 *       looking at a second earlier landed on a dead end. Documents are stored
 *       in the session's cache (they are rendered per user), never in the shared
 *       runtime cache.
 *
 *   /_next/static/**, /icons/**
 *       cache-first and treated as immutable — these URLs are content-hashed
 *       (or hand-versioned, for the icons) so a cache hit is always correct.
 *
 *   other same-origin GETs
 *       stale-while-revalidate — instant response from cache, refreshed in the
 *       background for the next visit.
 *
 *   /api/**
 *       cache-first for this session's reads, with the network refresh handed to
 *       `event.waitUntil`; a read with nothing cached is bounded by
 *       `API_TIMEOUT_MS`. Only a read with nothing cached and no answer returns
 *       503 `{ "offline": true }`, so the client can still tell "offline" apart
 *       from "server said no".
 *
 *       Cache-first is only safe because a write invalidates the reads it
 *       affects: the page posts `{ type: 'invalidate', prefixes }` after a
 *       write lands, and the worker deletes the matching entries before the
 *       next read can be answered with the pre-write body. Without that,
 *       completing a task and navigating back would replay the pre-write list.
 *
 *       The previous version of this file refused to cache the API at all, and
 *       the reason it gave was correct: ONE cache shared by every account on the
 *       device leaks between them. The cache is therefore not shared — it is
 *       named after the session (`api-<scope>-<version>`) and the previous
 *       session's cache is deleted the moment a different one is announced, and
 *       again on sign-out. See "session scoping" below. Reads that are
 *       authenticated with the session cookie are still never cached in a cache
 *       that another session could read.
 *
 *   route payloads (RSC)
 *       the App Router's own fetches for a client-side route change
 *       (`?_rsc=…`, `RSC: 1`) — cache-first, exactly like an API read. They are
 *       per-user route data, so they live in the session cache and are deleted
 *       with it. Without them a tab tap with no connection cannot render
 *       anything: the router has no payload for the route it was asked for.
 *
 *   /api/auth/**
 *       network-only, never cached, never replaced with an offline response.
 *       These carry credentials and session state; a cached answer to "who is
 *       signed in?" would be a lie with consequences.
 *
 *   non-GET requests, cross-origin requests
 *       never intercepted and never cached, under any circumstances. A write is
 *       never queued here: the client owns the write queue (see
 *       `src/lib/offline-queue.ts`), because a queue inside a worker is lost the
 *       moment iOS reclaims it.
 *
 *   responses with `Cache-Control: no-store`
 *       never cached by the runtime strategies (see `isCacheable`), regardless of
 *       resource class. The API cache applies its own, narrower gate
 *       (`isApiCacheable`): every API response carries `no-store, private`
 *       because it must not sit in a SHARED cache — which is exactly what a
 *       per-session cache is not.
 *
 * ---------------------------------------------------------------------------
 * Session scoping — what identifies the session from inside this worker
 * ---------------------------------------------------------------------------
 *
 * Nothing the worker can read for itself. The session cookie is `httpOnly`, so
 * there is no `document.cookie` here; `self.cookieStore` exists only in
 * Chromium; and a worker that could read the cookie would be reading a rotating
 * credential rather than an identity. So the page answers the question and sends
 * the answer:
 *
 *     GET /api/auth/get-session -> session.id -> FNV-1a hash -> "s1a2b3c4d"
 *         -> postMessage({ type: 'session', scope })
 *
 * The worker stores that opaque scope in `META_CACHE` (so it survives a worker
 * restart, which on iOS is every few minutes), names the API cache after it, and
 * deletes every other scope's cache on sight. `{ type: 'sign-out' }` drops the
 * API caches and the stored scope outright. The page runs that purge on sign-out
 * as well (`purgeSession()` in `src/lib/session-scope.ts`), so the same guarantee
 * holds even if the message never arrives.
 *
 * ---
 *
 *   `{ type: 'cache-document', url }`
 *       the page asking for its OWN document to be kept. This exists because the
 *       very first controlled load cannot cache itself: on a first visit the
 *       page starts before `clients.claim()`, so its navigation request never
 *       reached this worker. The worker only ever caches a document when a
 *       request passes through it, which is why a cold offline open had nothing
 *       to serve and fell through to `/offline`. The page therefore says "this
 *       is my URL, keep it" after the worker is in control — see
 *       `requestDocumentCache()` in `src/lib/session-scope.ts`, which rides the
 *       same message channel as the session scope.
 *
 *       It is sent once per page load, never per navigation. The document is
 *       stored under its exact URL in the session cache, exactly like one that
 *       passed through `fetch`, so it can only ever be served at that URL.
 *
 * ---------------------------------------------------------------------------
 * BUMP `VERSION` ON EVERY DEPLOY THAT CHANGES A PRECACHED FILE
 * ---------------------------------------------------------------------------
 * The name change is what retires the previous caches in `activate`; there is
 * no other invalidation mechanism, because a cache-first shell can never
 * discover a new build by itself. Keep the `tasktick-v<n>` shape.
 *
 * This is not optional bookkeeping. A deploy that changes the app but leaves
 * this string alone does not simply serve a stale page: because `sw.js` itself
 * is byte-identical, the browser never installs a new worker at all, so existing
 * clients stay pinned to the old shell AND the old content-hashed chunks
 * indefinitely.
 *
 * This comment used to claim `npm run verify:sw` guarded it. **No such
 * script existed**, so nothing did, and three releases shipped with a
 * byte-identical sw.js — the user ran an app three versions old and reported
 * its features as broken. There is a real `npm run verify:sw`
 * (`scripts/check-sw-version.mjs`) now, and it refuses exactly this.
 *
 *   >>>  VERSION  <<<
 */

const VERSION = 'tasktick-v78';

const PRECACHE_CACHE = `precache-${VERSION}`;
const RUNTIME_CACHE = `runtime-${VERSION}`;
/** Tiny cache holding the scope of the session the API cache belongs to. */
const META_CACHE = `meta-${VERSION}`;
/** Prefix of every per-session API cache: `api-<scope>-<version>`. */
const API_CACHE_PREFIX = 'api-';
/** Key inside META_CACHE holding the opaque session scope. */
const SESSION_KEY = '/__session';
/**
 * How long a read with NOTHING cached waits for the network before answering
 * the machine-readable "offline" response.
 *
 * A read that already has a cached copy is answered from it immediately (the
 * network refresh is a background concern); this is the hard ceiling for the
 * case with no local copy to fall back on, so a link that HANGS rather than
 * refuses still resolves instead of holding the screen until the browser's own
 * timeout. It keeps running and warms the entry for the next read, so a
 * connection that recovers mid-request is not wasted.
 *
 * The value is a latency budget, not an availability one: "bad cell service" is
 * a latency problem first. A healthy connection answers well inside this window.
 */
const API_TIMEOUT_MS = 1500;

/**
 * How long a *navigation* waits for the network before falling back to cache.
 *
 * Navigations had no timeout at all, so on a connection that hangs rather than
 * refuses — which is what a weak signal does — the browser's own timeout decided
 * and the user watched a frozen screen for tens of seconds. A hard ceiling here
 * is what turns "everything froze, then it switched" into a screen that appears.
 */
const NAVIGATION_TIMEOUT_MS = 3000;

/** Older entries are dropped once the API cache grows past this many reads. */
const API_CACHE_MAX_ENTRIES = 120;

/**
 * The header that says "the origin's answer, or the copy I already had".
 *
 * The page sends it on a read it is making *because* something changed — a
 * revalidation on resume, a refetch after a write. Those reads must not be
 * answered from this cache: the copy here is the body from before the change,
 * and handing it back is how a screen came back from an app switch showing the
 * month it had before. The sender is `src/lib/api-client.ts`; see
 * `FRESH_READ_HEADER` there.
 */
const FRESH_READ_HEADER = 'X-TaskTick-Fresh';

/**
 * Bumped whenever this session's cached reads are dropped.
 *
 * A read that started before the drop has a `fetch` in flight and stores its
 * response when it lands — which is a body the page has already invalidated and
 * is right now replacing. The cache is per-session and the entry would be
 * overwritten by the refetch in the ordinary case, but a *later* read of a
 * prefix nothing refetched would be served the superseded body. Capturing this
 * number when the read starts and comparing it before storing is what makes a
 * drop mean "nothing that began before me is stored".
 */
let apiEpoch = 0;

/** The app shell: one HTML document that boots the client router offline. */
const SHELL_URL = '/';
/**
 * Where the root sends a signed-in visitor, and therefore where a launch of the
 * installed app starts too.
 *
 * `/` is a redirect route (`src/app/page.tsx` sends a signed-in user to
 * `/tasks`, a signed-out one to `/login`). A redirect is deliberately never
 * cached, so there is no document for `/` — which used to leave a cold start of
 * the INSTALLED app staring at the last-resort "couldn't load its app shell"
 * page, even though the very screen it wanted was sitting in the session cache.
 * The manifest now starts the app here directly, so an installed launch is one
 * navigation with a cacheable document behind it; `/` is still redirected to this
 * route for a browser launch (bookmark, typed URL, a link without a path), which
 * keeps the exact-URL rule intact — `/tasks` is served only at `/tasks`.
 */
const LANDING_URL = '/tasks';
/** Dedicated "you are offline" route, the final fallback for navigations. */
const OFFLINE_URL = '/offline';

/**
 * Everything needed to boot and look like TaskTick with no network at all.
 *
 * `LANDING_URL`, not `SHELL_URL`, and that is the whole point of this list.
 * `/` is a redirect route, so `fetch('/')` follows it and comes back with
 * `redirected: true` — which `precacheOne` refuses by design, because caching a
 * login redirect under the shell's URL would hand an offline visitor a sign-in
 * page that cannot work. The result was that this list precached NO document at
 * all: every cold launch, including the very first one after installing, had
 * nothing to paint from until a navigation had gone through the worker and
 * stored a document at its exact URL.
 *
 * Asking for the landing route itself gets a real 200 document (signed in) or a
 * redirect to `/login` (signed out, still refused), so the installed app has a
 * document — and its content-hashed chunks, see `precacheDocumentTree` — from
 * the moment it is installed. That is what makes the launch after the install
 * instant rather than network-bound.
 */
const PRECACHE_URLS = [
  LANDING_URL,
  OFFLINE_URL,
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-192.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/icons/favicon.png',
];

/**
 * Every tab the shell can open offline, kept for the session beside the landing
 * route.
 *
 * `/tasks` alone is not enough: the tabs are separate documents, and a document
 * reaches this worker only when a navigation goes through it (`primeDocument`)
 * or the page asks (`cache-document`). So a phone that had not opened the
 * calendar since the last deploy — which deletes every `api-*` cache in
 * `activate`, documents included — launched `/tasks` from the precache and then
 * landed on `/offline` the moment the calendar was tapped. The tabs are the app,
 * so the tabs are what is kept.
 */
const PRIMARY_ROUTES = [LANDING_URL, '/today', '/calendar', '/habits', '/settings'];

/** Content-hashed (or hand-versioned) prefixes: a hit is always correct. */
const IMMUTABLE_PREFIXES = ['/_next/static/', '/icons/'];

const API_PREFIX = '/api/';

/* ==========================================================================
 * lifecycle
 * ========================================================================== */

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(PRECACHE_CACHE);

      /*
       * The two HTML documents are precached together with the assets they
       * reference.
       *
       * Caching the HTML alone is not enough to render a page offline. A Next.js
       * document pulls content-hashed chunks (`/_next/static/chunks/...`), and
       * those hashes do not exist until a build does, so they cannot be listed
       * above. The result was an offline page that loaded its HTML and then died
       * with `ChunkLoadError` — "Application error: a client-side exception has
       * occurred" — because the script it needed had never been cached.
       *
       * Reading each document's own asset references at install time is what
       * closes that gap. `/offline` is otherwise never visited online, so its
       * chunks would never enter the runtime cache either.
       */
      await Promise.all(PRECACHE_URLS.map((url) => precacheOne(cache, url)));
      await Promise.all([precacheDocumentTree(cache, LANDING_URL), precacheDocumentTree(cache, OFFLINE_URL)]);

      /*
       * No `skipWaiting()` here, deliberately. Waiting is the whole point of the
       * update prompt: a new build installs and then sits in `waiting` until the
       * page asks it to take over (`{ type: 'SKIP_WAITING' }` in the message
       * handler below), which keeps a mid-session swap from mixing an old page
       * with new chunks.
       *
       * Calling it here instead made the new worker activate on its own, so
       * `clients.claim()` in `activate` fired `controllerchange` and the page
       * reloaded itself. The prompt flashed for a frame, and its Reload button
       * posted `SKIP_WAITING` to a worker that was already active — a no-op. The
       * prompt exists to ask, so the worker has to wait to be asked.
       */
    })(),
  );
});

/**
 * Caches an HTML document together with every build asset it references.
 *
 * Deliberately one level deep: this covers the page's own entry chunk, which is
 * what the offline fallback needs. Chunks pulled in later by client-side
 * navigation are handled by the runtime cache on the way through, as they always
 * were.
 */
async function precacheDocumentTree(cache, url) {
  try {
    const response = await fetch(new Request(url, { cache: 'reload' }));
    if (!response.ok || response.redirected) {
      throw new Error(`${response.status}${response.redirected ? ' (redirected)' : ''}`);
    }

    const html = await response.clone().text();
    await cache.put(url, response);

    const assets = new Set();
    for (const match of html.matchAll(/(?:src|href)="(\/_next\/[^"]+)"/g)) {
      assets.add(match[1]);
    }
    await Promise.all([...assets].map((asset) => precacheOne(cache, asset)));
  } catch (error) {
    console.warn('[sw] document precache skipped', url, error);
  }
}

/**
 * Install-time precache of one allow-listed URL.
 *
 * This is the ONE place that deliberately stores a response the runtime
 * strategy would refuse: Next renders the app shell with
 * `Cache-Control: no-store`, and an offline-first shell is precisely the file
 * we must keep. The list above is short, reviewed and versioned, which is a
 * very different proposition from caching arbitrary traffic in `fetch` (where
 * `isCacheable` gates every write).
 *
 * A failure here is logged and tolerated, so a single missing entry (e.g. an
 * app without `/offline`) cannot leave the device with no worker at all.
 */
async function precacheOne(cache, url) {
  try {
    // `cache: 'reload'` bypasses the HTTP cache so a redeploy cannot bake a
    // stale shell into the new worker's precache.
    const response = await fetch(new Request(url, { cache: 'reload' }));
    // Never store a login redirect under the shell's URL: offline visitors
    // would be shown a sign-in page that cannot possibly work.
    if (!response.ok || response.redirected) {
      throw new Error(`${response.status}${response.redirected ? ' (redirected)' : ''}`);
    }
    await cache.put(url, response);
  } catch (error) {
    console.warn('[sw] precache skipped', url, error);
  }
}

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      /*
       * Only this version's caches survive, and only the three the worker owns
       * by name. Every per-session API cache is deliberately NOT kept: its name
       * carries the version, so a deploy retires it, and the page re-announces
       * its session on the next load and starts a fresh one. Carrying an old
       * session's cached reads across a deploy would be exactly the kind of
       * long-lived leak this design exists to avoid.
       */
      const keep = new Set([PRECACHE_CACHE, RUNTIME_CACHE, META_CACHE]);
      const names = await caches.keys();
      await Promise.all(names.filter((name) => !keep.has(name)).map((name) => caches.delete(name)));

      // Navigation preload lets the browser start the HTML request in parallel
      // with worker startup instead of after it.
      if (self.registration.navigationPreload) {
        try {
          await self.registration.navigationPreload.enable();
        } catch (error) {
          console.warn('[sw] navigation preload unavailable', error);
        }
      }

      await self.clients.claim();
    })(),
  );
});

/* The update prompt in `ServiceWorkerRegistrar` asks the waiting worker to take
 * over; the page reloads on `controllerchange`. The `session`/`sign-out`
 * messages are the page telling this worker which session the local data belongs
 * to, and `invalidate` is the page telling it which reads a write has just
 * made stale — see "Session scoping" at the top of the file. */
self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;

  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
    return;
  }

  /*
   * A write landed in the page, so the reads it affects must go before the next
   * cache-first read can replay the pre-write body. The page may transfer a
   * port to wait for the deletion (see `revalidate()` in `src/lib/store.ts`), so
   * acknowledging it is what lets a forced refetch not race the drop.
   */
  if (data.type === 'invalidate' && Array.isArray(data.prefixes)) {
    const work = invalidateSessionReads(data.prefixes).then(() => {
      const port = event.ports && event.ports[0];
      if (port) port.postMessage({ ok: true });
    });
    if (typeof event.waitUntil === 'function') event.waitUntil(work);
    return;
  }

  const work =
    data.type === 'session' && typeof data.scope === 'string' && data.scope
      ? setSessionScope(data.scope)
      : data.type === 'sign-out'
        ? clearSessionScope()
        : data.type === 'cache-document' && typeof data.url === 'string' && data.url
          ? cacheCurrentDocument(data.url)
          : null;

  if (work && typeof event.waitUntil === 'function') event.waitUntil(work);
});

/* ==========================================================================
 * session scope
 * ========================================================================== */

/**
 * The current session's scope, memoised for this worker's lifetime and persisted
 * in `META_CACHE` so a restarted worker does not have to wait for the page to
 * tell it again.
 */
let sessionScope;

async function readSessionScope() {
  if (sessionScope !== undefined) return sessionScope;
  try {
    const meta = await caches.open(META_CACHE);
    const stored = await meta.match(SESSION_KEY);
    sessionScope = stored ? (await stored.text()) || null : null;
  } catch (error) {
    console.warn('[sw] session scope unavailable', error);
    sessionScope = null;
  }
  return sessionScope;
}

function apiCacheName(scope) {
  return `${API_CACHE_PREFIX}${scope}-${VERSION}`;
}

/**
 * Adopts `scope` as the session this worker caches for, and deletes every other
 * session's cache. This is the moment the previous account's data stops being
 * reachable from this device.
 */
async function setSessionScope(scope) {
  sessionScope = scope;
  try {
    const meta = await caches.open(META_CACHE);
    await meta.put(SESSION_KEY, new Response(scope, { headers: { 'Content-Type': 'text/plain' } }));
  } catch (error) {
    console.warn('[sw] could not persist the session scope', error);
  }

  const mine = apiCacheName(scope);
  const names = await caches.keys();
  await Promise.all(
    names.filter((name) => name.startsWith(API_CACHE_PREFIX) && name !== mine).map((name) => caches.delete(name)),
  );

  /*
   * Keep the landing document, once the session it belongs to is known.
   *
   * This is what a launch reads first, and the only thing that can put it there
   * is a navigation that went through this worker (see `navigationNetworkFirst`)
   * or the page asking (`cache-document`). Both miss the case that matters most:
   * a phone that opens the app, cannot reach the server within the handshake
   * timeout, and therefore never reports a URL to keep. The scope message is sent
   * from the stored scope alone, so priming here means the NEXT launch is instant
   * even if this one never got an answer. `primeDocument` skips its fetch when a
   * copy is already stored, so this costs one `cache.match` per session message.
   *
   * `PRIMARY_ROUTES` covers the rest of the shell for the same reason: a tab
   * that was never opened since the last deploy has no document of its own, and
   * `/calendar` used to answer the tap with `/offline`.
   */
  try {
    const cache = await caches.open(mine);
    await Promise.all(PRIMARY_ROUTES.map((url) => primeDocumentTree(cache, url)));
  } catch (error) {
    console.warn('[sw] could not keep the landing documents', error);
  }
}

/** Sign-out: the cached reads and the scope they belong to both go. */
async function clearSessionScope() {
  sessionScope = null;
  try {
    const meta = await caches.open(META_CACHE);
    await meta.delete(SESSION_KEY);
  } catch (error) {
    console.warn('[sw] could not clear the session scope', error);
  }

  const names = await caches.keys();
  await Promise.all(names.filter((name) => name.startsWith(API_CACHE_PREFIX)).map((name) => caches.delete(name)));
}

/**
 * Drops this session's cached reads whose pathname a write invalidated.
 *
 * The worker never sees a write — non-GET requests are deliberately not
 * intercepted — so the page that performed it says which read prefixes are now
 * stale. This is the other half of making reads cache-first: without it, a read
 * answered from cache would keep returning the body from before the write.
 *
 * Only pathnames are matched, and only within this session's cache. Route
 * documents and RSC payloads do not start with `/api/`, so a data write cannot
 * accidentally evict the route the user is on.
 */
async function invalidateSessionReads(prefixes) {
  const wanted = prefixes.filter((prefix) => typeof prefix === 'string' && prefix.startsWith(API_PREFIX));
  if (wanted.length === 0) return;

  /*
   * Bumped before the first `await`, so a read that is already in flight — and
   * whose response is on its way back — is told that its body is superseded.
   */
  apiEpoch += 1;

  const scope = await readSessionScope();
  if (!scope) return;

  const cache = await caches.open(apiCacheName(scope));
  const keys = await cache.keys();
  const doomed = keys.filter((key) => {
    const pathname = new URL(key.url).pathname;
    return wanted.some((prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`));
  });
  await Promise.all(doomed.map((key) => cache.delete(key)));
}

/* ==========================================================================
 * fetch
 * ========================================================================== */

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);

  // Never touch writes, and never touch another origin — a cross-origin
  // response cannot be inspected (opaque) and must not be stored.
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  if (url.pathname.startsWith(API_PREFIX)) {
    // Credentials and session state are never cached, and never replaced with an
    // invented offline answer: a client that cannot ask "who am I?" must be told
    // so, not handed a stale identity.
    if (url.pathname.startsWith('/api/auth/')) {
      event.respondWith(fetch(request));
      return;
    }
    /*
     * An attachment's bytes are fetched, not read.
     *
     * The list at `/api/attachments` is an ordinary JSON read and stays on the
     * cached path below, but `/api/attachments/<id>` returns the file itself:
     * 25 MB of PDF or JPEG that is pointless to keep in a per-session cache and
     * cannot be replayed offline. It also must not be *cut off*: the bounded read
     * answers a slow network with the machine-readable offline document after
     * `API_TIMEOUT_MS`, and framed in a preview that document is a page of JSON
     * where the photograph should be. So the request goes straight to the
     * network and is allowed to take as long as it takes.
     */
    if (url.pathname.startsWith('/api/attachments/')) {
      event.respondWith(fetch(request));
      return;
    }
    event.respondWith(sessionRead(request, event));
    return;
  }

  if (isRoutePayloadRequest(request, url)) {
    event.respondWith(sessionRead(request, event));
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(navigationNetworkFirst(event));
    return;
  }

  if (IMMUTABLE_PREFIXES.some((prefix) => url.pathname.startsWith(prefix))) {
    event.respondWith(cacheFirst(request));
    return;
  }

  event.respondWith(staleWhileRevalidate(request, event));
});

/* ==========================================================================
 * strategies
 * ========================================================================== */

/**
 * Navigation: cache-first when this session already has the exact URL, else the
 * network bounded by `NAVIGATION_TIMEOUT_MS`, then the precached shell, then
 * `/offline`.
 *
 * `event.preloadResponse` is the request the browser already made for us.
 */
async function navigationNetworkFirst(event) {
  const request = event.request;
  const scope = await readSessionScope();
  // Documents are rendered per user, so they live in the session's cache and
  // nowhere else. Before the worker knows the session there is nothing safe to
  // read or write here.
  const cache = scope ? await caches.open(apiCacheName(scope)) : null;
  const key = new Request(request.url, { method: 'GET' });

  try {
    /*
     * The preload and the fallback fetch are ONE request, and both are inside
     * the same race.
     *
     * `event.preloadResponse` used to be awaited on its own, ahead of the race.
     * With navigation preload enabled it is the request that is actually in
     * flight, so a link that HANGS rather than fails held the navigation for as
     * long as the browser's own request timeout — the documented
     * `NAVIGATION_TIMEOUT_MS` ceiling was never reached. Measured on a link
     * delayed by 20s: the navigation never resolved at all (>40s) even though
     * the document was already in this session's cache. Racing the whole thing
     * is what makes the ceiling mean what the comment above says it means.
     */
    const network = (async () => {
      const preloaded = await event.preloadResponse;
      if (preloaded) return preloaded;
      return fetch(request);
    })();
    /*
     * The loser of the race must not surface later as an unhandled rejection:
     * when the cached copy is served, the request is still in flight and may yet
     * fail.
     */
    void network.catch(() => undefined);
    /*
     * Cache-first: a document this session already has for this exact URL is the
     * answer, and the request stays alive to refresh it for the next visit.
     *
     * This is the whole point of the change. The previous version waited out
     * a cached-response grace on the network before falling back, and a
     * screen whose reads are chained — document, then bootstrap, then the
     * route's own data — paid that grace once per link in the chain.
     */
    if (cache) {
      const cachedDocument = await cache.match(key);
      if (isDocumentBody(cachedDocument)) {
        if (typeof event.waitUntil === 'function') event.waitUntil(storeDocument(cache, key, network));
        return cachedDocument;
      }
      if (cachedDocument) {
        /*
         * This session's cache holds something that is not a page at a page's
         * URL — a route payload stored here by a worker older than
         * `sessionReadKey`. Serving it paints serialized flight data, so it is
         * dropped instead, and the navigation carries on to the branches below
         * as if nothing had been cached.
         */
        if (typeof event.waitUntil === 'function') event.waitUntil(cache.delete(key));
      }

      /*
       * The install-time copy, which is the difference between "instant" and
       * "instant after the first visit".
       *
       * Everything above this line requires a document stored in THIS session's
       * cache, and a document only gets there once a navigation has passed
       * through this worker — so the first launch of a freshly installed app, and
       * any launch after a deploy (which retires the session cache), had nothing
       * to serve and paid the network race below. The precache has a document for
       * the landing route from install time, at its exact URL, so an exact-path
       * match is only reused where it is valid (see the "cached HTML is only ever
       * valid at the URL it was cached for" note in the catch below).
       *
       * Serving it is safe because the worker knows this launch belongs to a
       * session — `cache` only exists once a scope is known, and a signed-out
       * visit never stored a document here (the install fetch follows the
       * redirect to `/login`, and a redirect is refused).
       *
       * The session copy is then written in the background, so the next launch
       * takes the branch above and the precache is only ever the first resort.
       */
      const precache = await caches.open(PRECACHE_CACHE);
      const precachedDocument = await precache.match(key);
      if (isDocumentBody(precachedDocument)) {
        if (typeof event.waitUntil === 'function') event.waitUntil(storeDocument(cache, key, network));
        return precachedDocument;
      }

      /*
       * The same tab, opened with a different query string.
       *
       * The tabs are not linked bare: the calendar destination the shell renders
       * is `/calendar?calendar=<id>`, and the app keeps its state in the query
       * (a date, a filter), so the URL a tap asks for almost never equals the one
       * that was primed. Exact matching left those taps with nothing and sent
       * them to `/offline` — the whole report — even though the tab's own
       * document was on disk. The route is the same one the document was cached
       * for; only the view state differs, and the client reads that from
       * `location` anyway. A different PATH is still refused, exactly as the note
       * on the catch below says: a payload describing another route is the thing
       * that crashes React.
       */
      const requestedPath = new URL(request.url).pathname;
      if (PRIMARY_ROUTES.includes(requestedPath)) {
        const samepath = (await cache.keys()).find((stored) => {
          const url = new URL(stored.url);
          /* A payload is not a document, whatever path it is filed under. */
          return url.pathname === requestedPath && !url.searchParams.has('_rsc');
        });
        if (samepath) {
          const sibling = await cache.match(samepath);
          if (isDocumentBody(sibling)) {
            if (typeof event.waitUntil === 'function') event.waitUntil(storeDocument(cache, key, network));
            return sibling;
          }
        }
      }
    }
    /*
     * The installed app's LAUNCH url, answered without waiting on the network.
     *
     * `manifest.webmanifest` starts the app at `/`, and `/` is a redirect route:
     * its response is `redirected`, which `isDocumentCacheable` refuses, so this
     * session's cache can never hold a document for it. Every cold launch
     * therefore fell through to the wait below — the full network round trip on a
     * good link, `NAVIGATION_TIMEOUT_MS` on a bad one — before the fallback
     * redirected to the landing route. That wait IS the launch delay: the app was
     * waiting for a document it can never use.
     *
     * The redirect is the cheap part, because the browser follows it and asks for
     * LANDING_URL next — and that navigation is cache-first (above), so the screen
     * paints from the copy already on disk. One cache lookup replaces the whole
     * round trip, which is what makes a launch instant at any signal strength.
     *
     * Only when the landing document is really cached: redirecting into a route
     * with nothing to serve would trade one round trip for two. The network
     * request started above is left running to refresh the copy for next time.
     */
    if (cache && new URL(request.url).pathname === SHELL_URL) {
      const landingKey = new Request(landingUrl(), { method: 'GET' });
      /*
       * Either copy will do: the session's own, or the install-time one. A launch
       * from the home screen now goes straight to `LANDING_URL`
       * (`manifest.webmanifest`), so this covers the browser case — a bookmark,
       * a typed URL, a link shared without a path.
       */
      const landingCached =
        (await cache.match(landingKey)) ?? (await (await caches.open(PRECACHE_CACHE)).match(landingKey));
      if (landingCached) {
        if (typeof event.waitUntil === 'function') event.waitUntil(refreshLandingDocument(cache));
        return Response.redirect(landingUrl(), 302);
      }
    }

    /*
     * Nothing cached: wait for the network, but not forever. A first visit to an
     * uncached route on a slow-but-alive link must still get the fresh document
     * rather than be pushed to /offline early.
     */
    const winner = await Promise.race([network, delay(NAVIGATION_TIMEOUT_MS)]);
    if (!winner) throw new Error('navigation-timeout');
    const response = winner;
    if (cache && isDocumentCacheable(response)) {
      /*
       * Not awaited. `cache.put` streams the whole document into the cache, and
       * awaiting it here meant the page's own HTML was held back until that write
       * finished — a cost the user pays on every navigation, on storage that is
       * slowest exactly where it matters. `waitUntil` keeps the worker alive to
       * finish the write without making the screen wait for it.
       */
      const store = cache
        .put(key, response.clone())
        .then(() => trimApiCache(cache))
        .catch((error) => console.warn('[sw] navigation not cached', request.url, error));
      if (typeof event.waitUntil === 'function') event.waitUntil(store);
    }
    return response;
  } catch (error) {
    const requestedPath = new URL(request.url).pathname;

    if (cache) {
      const cached = await cache.match(key);
      if (cached) return cached;
    }

    const precache = await caches.open(PRECACHE_CACHE);

    /*
     * Cached HTML is only ever valid at the URL it was cached for.
     *
     * A Next.js App Router document carries the RSC payload for one specific
     * route. Serving a cached document at a DIFFERENT path — the root shell for
     * /settings, or even /offline for /settings — hands React a payload
     * describing another route, and the client throws:
     *
     *   "Application error: a client-side exception has occurred"
     *
     * which is a page that renders nothing and responds to nothing. So the only
     * permitted reuse is an exact-path match.
     */
    if (requestedPath === SHELL_URL) {
      const cached = await precache.match(requestedPath);
      if (cached) return cached;

      /*
       * The root is a redirect route, so there is usually no document for it
       * (see LANDING_URL). Offline, answer it the way the server would — by
       * sending the browser to the landing route — instead of falling through
       * to a page that says the app shell could not be loaded. If that route is
       * not cached either it follows the ordinary path to /offline below, so
       * this can only ever improve on the last-resort document.
       */
      return Response.redirect(landingUrl(), 302);
    }

    if (requestedPath === OFFLINE_URL) {
      const cached = await precache.match(requestedPath);
      if (cached) return cached;

      // /offline is itself unreachable and uncached. This document is
      // payload-free, so unlike a cached route it IS safe to serve anywhere.
      return new Response(LAST_RESORT_HTML, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }

    /*
     * Any other failing navigation is REDIRECTED to /offline rather than
     * answered with a cached document.
     *
     * The redirect is what makes it correct: the browser then requests /offline
     * itself, that request fails too, and the exact-path branch above serves the
     * precached /offline document at its own URL — so route and payload agree.
     * The user sees the offline page with a correct address bar instead of a
     * broken render.
     */
    return Response.redirect(new URL(OFFLINE_URL, self.location.origin).href, 302);
  }
}

/**
 * Whether a navigation response may be kept as this session's copy of that URL.
 *
 * Only a real HTML document is stored. A redirect is refused (`fetch` follows it
 * and reports `redirected`), which is what keeps a login redirect out of the
 * cache — offline visitors must never be shown a sign-in page that cannot work.
 */
function isDocumentCacheable(response) {
  if (!response || !response.ok || response.redirected) return false;
  const contentType = response.headers.get('Content-Type') || '';
  return contentType.includes('text/html');
}

/** Content-hashed assets: cache-first, network only on a miss. */
async function cacheFirst(request) {
  /*
   * The install-time list is consulted first, and that is not a micro-
   * optimisation: the document module install caches (`precacheDocumentTree`)
   * pulls in this route's whole JS and CSS, and if they lived only in
   * `RUNTIME_CACHE` the first launch would render the cached HTML and then fetch
   * every chunk it references over the network — the exact round trips the
   * precache exists to avoid. Content-hashed URLs make a hit always correct, so
   * the order between the two caches cannot go stale.
   */
  const precache = await caches.open(PRECACHE_CACHE);
  const precached = await precache.match(request);
  if (precached) return precached;

  const cache = await caches.open(RUNTIME_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;

  const response = await fetch(request);
  if (isCacheable(request, response)) await cache.put(request, response.clone());
  return response;
}

/**
 * Stores a document that arrived after the cached copy was already served.
 *
 * The same background write the navigation strategy does when the fresh
 * response wins the race — here it is the *loser* of the race that has to land.
 */
function storeDocument(cache, key, network) {
  return network
    .then(async (response) => {
      if (!isDocumentCacheable(response)) return;
      await cache.put(key, response.clone());
      await trimApiCache(cache);
    })
    .catch(() => undefined);
}

/** The landing route's absolute URL, which an instant launch redirects to. */
function landingUrl() {
  return new URL(LANDING_URL, self.location.origin).href;
}

/**
 * Refreshes the landing document an instant launch painted from.
 *
 * The user's navigation was for `/`, whose answer is a redirect — and a redirect
 * can never be cached as `/tasks` (it is `redirected`, so `isDocumentCacheable`
 * refuses it). Asking for the landing route directly is what produces a cacheable
 * document. It runs in the background: the screen has already painted from the
 * copy on hand, so the user waits for nothing.
 */
function refreshLandingDocument(cache) {
  return primeDocument(cache, landingUrl(), { force: true });
}

/**
 * Everything else same-origin: answer from cache immediately, refresh in the
 * background. `event.waitUntil` keeps the worker alive for the revalidation.
 */
async function staleWhileRevalidate(request, event) {
  const cache = await caches.open(RUNTIME_CACHE);
  const cached = await cache.match(request);

  const revalidation = fetch(request)
    .then(async (response) => {
      if (isCacheable(request, response)) await cache.put(request, response.clone());
      return response;
    })
    .catch(() => undefined);

  if (cached) {
    event.waitUntil(revalidation);
    return cached;
  }

  const fresh = await revalidation;
  // Nothing cached and no network: hand the page a real network error rather
  // than inventing content for an asset we know nothing about.
  return fresh || Response.error();
}

/**
 * A route payload request: the App Router asking for one route's RSC payload on
 * a client-side navigation. `RSC: 1` is the header; `_rsc` is the cache-busting
 * parameter it is paired with. Either is enough to recognise one.
 */
function isRoutePayloadRequest(request, url) {
  if (request.headers.get('RSC') === '1') return true;
  return url.searchParams.has('_rsc');
}

/**
 * The cache key a session read is stored under.
 *
 * An API read keys on its URL alone (see the note at the call site: the cache is
 * per session, so the cookie must not be part of the key).
 *
 * A route payload needs one more rule, and it is the difference between a cold
 * start that paints the app and one that paints `1:"$Sreact.fragment"` in
 * monospace. Not every flight request carries `_rsc`: `router.refresh()` and the
 * first client-side navigation ask for the plain URL with an `RSC: 1` header, so
 * their URL is exactly the URL of the DOCUMENT for the same route. Stored under
 * that key, the payload sits where the next navigation looks for HTML, and
 * `navigationNetworkFirst` — cache-first by exact URL, deliberately — hands React
 * the serialized flight tree. The key therefore always names the payload, even
 * when the request did not: `_rsc=flight` is a fixed marker, because such a
 * request has no state hash to key on. Payloads keep working offline exactly as
 * they did; they simply stop competing with documents for a key.
 */
function sessionReadKey(request, url) {
  if (!isRoutePayloadRequest(request, url)) return new Request(request.url, { method: 'GET' });
  const key = new URL(url.href);
  if (!key.searchParams.has('_rsc')) key.searchParams.set('_rsc', 'flight');
  return new Request(key.href, { method: 'GET' });
}

/**
 * Whether a stored body is a document a navigation can be answered with.
 *
 * The counterpart of `sessionReadKey` for caches written by an older worker,
 * and a guard against the same class of mistake anywhere else: a body that is
 * not HTML is data, not a page, and answering a navigation with it paints the
 * data.
 */
function isDocumentBody(response) {
  if (!response) return false;
  return (response.headers.get('Content-Type') || '').includes('text/html');
}

/**
 * A read of this session's data: `/api/**` and route payloads.
 *
 * Three outcomes, in the order they are considered:
 *
 *   1. no session scope yet -> network-only. Caching a read before the worker
 *      knows which session it belongs to is how a cache leaks between accounts,
 *      so the honest default is to store nothing.
 *   2. this session already has a copy -> return it now, and refresh it in the
 *      background. A tab switch waits on this read, so it must not wait for the
 *      network at all.
 *   3. nothing cached -> wait for the network, bounded by `API_TIMEOUT_MS`; a
 *      read that is going to fail must not hold a screen until the browser's own
 *      timeout decides. With no copy and no answer, the 503 with the
 *      machine-readable `offline` flag goes back, exactly as before.
 *
 * The copy in (2) can only be trusted because a write invalidates it first — see
 * `invalidateSessionReads` and the `invalidate` message.
 *
 * One read opts out of (2): a revalidation carrying `FRESH_READ_HEADER` is a read
 * the page is making *because* something changed, so it is answered from the
 * network and only falls back to its own copy if the network does not answer.
 * See that constant for why the page has to be able to say so.
 */
async function sessionRead(request, event) {
  const scope = await readSessionScope();
  const url = new URL(request.url);
  // No session known: store nothing. An API read gets the machine-readable
  // offline answer; a route payload is passed straight through so the client
  // router sees an ordinary network failure and falls back the way it would
  // without a worker at all.
  if (!scope) return isRoutePayloadRequest(request, url) ? fetch(request) : apiNetworkOnly(request);

  const cache = await caches.open(apiCacheName(scope));

  /*
   * Route payloads prime their route's DOCUMENT as a side effect.
   *
   * A client-side navigation never asks this worker for a document, so `/calendar`
   * would have no cached document however often it was visited — and an offline
   * RELOAD of it would therefore land on `/offline`, losing the screen the user
   * was looking at. The payload request is the signal that the user is going to
   * that route, so the document is fetched and stored once, in the background,
   * only when it is not already cached.
   *
   * The URL is the one the payload was requested for, minus `_rsc` — the app puts
   * state in the query string (`/calendar?date=2026-09-19`), and a reload asks for
   * exactly that URL. Priming the bare pathname would cache a document nobody
   * ever requests.
   */
  if (isRoutePayloadRequest(request, url)) {
    const documentUrl = new URL(url.href);
    documentUrl.searchParams.delete('_rsc');
    event.waitUntil(primeDocument(cache, documentUrl.href));
  }

  /*
   * The cache key is the URL with the request's headers stripped.
   *
   * API responses are sent with `Vary: Cookie`, and the Cache API honours Vary
   * when matching. Keying on the live request would therefore store the cookie
   * with the entry and stop matching the moment better-auth rotates it — a cache
   * that silently empties itself every day. A cookie-less GET key is the same URL
   * for every read in this session's cache, which is sound precisely because the
   * cache itself belongs to one session.
   */
  const key = sessionReadKey(request, url);
  const cached = await cache.match(key);
  /** Whether this read insists on the origin's answer; see `FRESH_READ_HEADER`. */
  const wantsFresh = request.headers.get(FRESH_READ_HEADER) === '1';
  /** The cache generation this read belongs to; see `apiEpoch`. */
  const epoch = apiEpoch;

  const network = fetch(request)
    .then((response) => {
      /*
       * An answer that a drop has already superseded is not stored. It is still
       * returned to the caller that asked for it — the store discards a response
       * a newer load has replaced — but the cache keeps the newer body.
       */
      if (isSessionReadCacheable(request, response) && epoch === apiEpoch) {
        /*
         * Off the response path, for the same reason as a navigation: the caller
         * must not wait for a disk write it did not ask for.
         */
        const store = cache
          .put(key, response.clone())
          .then(() => trimApiCache(cache))
          .catch((error) => console.warn('[sw] read not cached', request.url, error));
        if (typeof event.waitUntil === 'function') event.waitUntil(store);
      }
      return response;
    })
    .catch(() => undefined);

  /*
   * Cache-first. A copy this session already has is the answer, and the request
   * is kept alive to refresh it for the next read. The page is not held for a
   * network round trip it did not ask for — that wait is the lag.
   *
   * `network` is started above and stores whatever it gets, so a connection that
   * returns mid-request still warms the entry.
   *
   * A read that asked for the origin's answer (`FRESH_READ_HEADER`) is the one
   * exception: it skips this branch entirely and is answered below, from the
   * network if the network answers at all.
   */
  if (cached && !wantsFresh) {
    if (typeof event.waitUntil === 'function') event.waitUntil(network);
    return cached;
  }

  /*
   * Nothing cached to serve sooner, so wait for the network — but not forever. A
   * read that is going to fail should not hold a screen until the browser's own
   * timeout decides; the hard ceiling turns it into the machine-readable offline
   * answer the client already understands.
   */
  const fresh = await Promise.race([network, delay(API_TIMEOUT_MS)]);
  if (fresh) return fresh;
  if (typeof event.waitUntil === 'function') event.waitUntil(network);
  /*
   * A read that insisted on the origin still prefers an old copy of this
   * session's own data to the machine-readable offline answer: it is the screen
   * the user left, and the request that timed out is still running and will
   * replace it. Only a read with nothing at all to fall back on gets the 503.
   */
  return cached ?? offlineResponse();
}

/**
 * Stores the page's own document in its session cache, at its exact URL.
 *
 * This is the request the worker could not observe for itself. On a first visit
 * the document that booted the app was fetched before the worker was
 * controlling, so the navigation strategy never saw it and nothing was stored;
 * from then on only client-side navigations (which do go through the worker)
 * populated the cache. A fresh offline open therefore had no document for its
 * URL and fell through to `/offline`.
 *
 * Only this worker's own origin is accepted, and only a real HTML document is
 * kept (`primeDocument` applies the same `isDocumentCacheable` gate as a
 * navigation), so a login redirect or an API path can never be stored. With no
 * session known nothing is stored either — that is the same per-session rule
 * every other write follows; the page retries on its next load.
 */
async function cacheCurrentDocument(rawUrl) {
  let target;
  try {
    target = new URL(rawUrl, self.location.origin);
  } catch (error) {
    return;
  }
  if (target.origin !== self.location.origin) return;
  if (target.pathname.startsWith(API_PREFIX) || target.pathname.startsWith('/_next/')) return;

  const scope = await readSessionScope();
  if (!scope) return;

  const cache = await caches.open(apiCacheName(scope));
  await primeDocument(cache, target.href);
}

/**
 * Fetches and stores one route's document, unless this session already has it.
 *
 * `force` skips that check: the caller holds a copy it is serving *now* and is
 * asking for the newer one behind it, so "already cached" is not an answer.
 */
async function primeDocument(cache, url, { force = false } = {}) {
  try {
    const key = new Request(url, { method: 'GET' });
    if (!force && (await cache.match(key))) return;
    const response = await fetch(key, { credentials: 'same-origin' });
    if (!isDocumentCacheable(response)) return;
    await cache.put(key, response.clone());
    await trimApiCache(cache);
  } catch (error) {
    // Offline, or the route needs a session that is gone: nothing to prime.
  }
}

/**
 * Fetches and keeps one tab's document, together with the build assets it names.
 *
 * `primeDocument` stores the HTML alone, which is all a navigation needs to
 * answer — but not enough for the page to come alive: a tab that was never
 * opened online has no entry chunk for its route, and the shell paints as
 * unstyled markup that never hydrates. So the document goes in the session
 * cache, where `isDocumentCacheable` keeps a real 200 and nothing else, and its
 * content-hashed chunks go in `RUNTIME_CACHE`, which `cacheFirst` consults for
 * every asset. The HTML is per-session; a hashed chunk is identical for
 * everyone, so it can be shared safely.
 */
async function primeDocumentTree(cache, url) {
  try {
    const key = new Request(url, { method: 'GET' });
    if (await cache.match(key)) return;
    const response = await fetch(new Request(url, { cache: 'reload' }));
    if (!isDocumentCacheable(response)) return;
    const html = await response.clone().text();
    await cache.put(key, response);
    await trimApiCache(cache);

    const runtime = await caches.open(RUNTIME_CACHE);
    const assets = new Set();
    for (const match of html.matchAll(/(?:src|href)="(\/_next\/[^"]+)"/g)) {
      assets.add(match[1]);
    }
    await Promise.all([...assets].map((asset) => precacheOne(runtime, asset)));
  } catch (error) {
    // Offline, or the route needs a session that is gone: nothing to prime.
  }
}

/** Resolves to `undefined` after `ms`, which is what makes the race above safe. */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Whether a session read may be stored: JSON API data, or a route payload.
 *
 * Stricter than `isCacheable` on purpose, and for different reasons: only a 200
 * of a known, per-session content type is stored, so an error envelope, a
 * redirect to login, or a streamed export can never be replayed to the user as
 * if it were data. The `no-store` header every API response carries is
 * deliberately ignored — it exists to keep authenticated data out of a SHARED
 * cache, and this one belongs to a single session.
 */
function isSessionReadCacheable(request, response) {
  if (request.method !== 'GET') return false;
  if (!response || response.status !== 200) return false;
  const contentType = response.headers.get('Content-Type') || '';
  return contentType.includes('application/json') || contentType.includes('x-component');
}

/**
 * Keeps the per-session API cache bounded.
 *
 * Reads are cached per exact query string (a month of calendar items, a task
 * window), so an app used for a year would otherwise accumulate one entry per
 * view it has ever opened. Cache keys come back in insertion order, so dropping
 * the first ones is a coarse least-recently-created eviction — enough to bound
 * the cache, which is all this needs to do.
 */
async function trimApiCache(cache) {
  const keys = await cache.keys();
  const excess = keys.length - API_CACHE_MAX_ENTRIES;
  if (excess <= 0) return;
  await Promise.all(keys.slice(0, excess).map((key) => cache.delete(key)));
}

/** `/api/**` with no session scope, or with nothing cached: network, or nothing. */
async function apiNetworkOnly(request) {
  try {
    return await fetch(request);
  } catch (error) {
    return offlineResponse();
  }
}

/** The machine-readable "the network is gone" answer the client understands. */
function offlineResponse() {
  return new Response(JSON.stringify({ offline: true, error: 'network-unavailable' }), {
    status: 503,
    statusText: 'Service Unavailable',
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

/**
 * The single gate in front of every `cache.put` in this file.
 * `no-store` responses are never stored, only GETs are eligible, and opaque
 * cross-origin responses never reach here (they are filtered in `fetch`).
 */
function isCacheable(request, response) {
  if (request.method !== 'GET') return false;
  if (!response || !response.ok || response.type === 'opaqueredirect') return false;
  const contentType = response.headers.get('Content-Type') || '';
  /*
   * React Server Component payloads are per-user data in a shared runtime cache.
   * They are excluded by content type rather than by request header because the
   * response is what must never be reused across sessions — the header is just
   * how they are usually requested.
   */
  if (contentType.includes('x-component')) return false;
  const cacheControl = response.headers.get('Cache-Control') || '';
  if (/(^|,)\s*no-store\s*(,|$)/i.test(cacheControl)) return false;
  return true;
}

/* ==========================================================================
 * push
 * ========================================================================== */

/**
 * Web Push display path. `PushPermissionPrompt` subscribes the browser and
 * POSTs the subscription to `/api/push/subscribe`; this handler is what turns a
 * server push into a visible notification. iOS requires an installed (Home
 * Screen) PWA for any of this to fire at all.
 *
 * A reminder sends more than a title: `url` is the screen the tap opens,
 * `actions` are the buttons it offers, and `data` is what a button reports back
 * so `notificationclick` can acknowledge the item without parsing the URL. Every
 * one of them is optional, and a payload without them renders exactly as it did
 * before they existed.
 */
self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch (error) {
    payload = { body: event.data ? event.data.text() : '' };
  }

  /*
   * A clear is a push with nothing to show: it names notifications that are no
   * longer true. Closing them here, in the worker, is the only way — a page
   * cannot reach a notification the worker displayed, and the shade belongs to
   * the platform rather than to the app.
   */
  if (payload.clear) {
    const tags = Array.isArray(payload.tags) && payload.tags.length > 0 ? payload.tags : [payload.tag || 'tasktick'];
    event.waitUntil(
      (async () => {
        const shown = await self.registration.getNotifications();
        for (const notification of shown) {
          if (tags.indexOf(notification.tag) !== -1) notification.close();
        }
      })(),
    );
    return;
  }

  const actions = Array.isArray(payload.actions)
    ? payload.actions.filter((entry) => entry && entry.action && entry.title)
    : [];

  event.waitUntil(
    self.registration.showNotification(payload.title || 'TaskTick', {
      body: payload.body || '',
      tag: payload.tag || 'tasktick',
      data: Object.assign({ url: payload.url || '/' }, payload.data || {}),
      icon: payload.icon || '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      // Omitted rather than sent empty: a platform that supports actions is
      // shown none when there are none, instead of an empty button row.
      ...(actions.length > 0 ? { actions } : {}),
    }),
  );
});

/**
 * Reports a notification's button to the server.
 *
 * The tap is the whole interaction — the app may never be opened — so this is a
 * plain `fetch`, and it is the same write the matching API route makes. A
 * failure is swallowed: the item stays where it was, which is where the user
 * would look for it anyway, and a notification is not the place to report a
 * network error.
 */
async function acknowledge(action, data) {
  if (!data || !data.source || !data.sourceId) return;
  try {
    await fetch('/api/reminders/ack', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: data.source,
        sourceId: data.sourceId,
        occurrenceKey: data.occurrenceKey || '',
        action: action,
      }),
    });
  } catch (error) {
    // Offline, or the session expired: nothing to do, and nothing to say.
  }
}

self.addEventListener('notificationclick', (event) => {
  const data = event.notification.data || {};
  const target = data.url || '/';
  const action = event.action || '';

  event.notification.close();

  /*
   * A button is a decision, not a navigation: it acknowledges the item and
   * stops, so the tap that dismissed the notification does not also open the
   * screen it just acted on. `default` is what a platform reports for a tap on
   * the body, so it falls through to the navigation below.
   */
  if (action && action !== 'default') {
    event.waitUntil(acknowledge(action, data));
    return;
  }

  event.waitUntil(
    (async () => {
      const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clientList) {
        if (new URL(client.url).origin === self.location.origin && 'focus' in client) {
          await client.focus();
          if ('navigate' in client) await client.navigate(target);
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});

/* ==========================================================================
 * last-resort document
 * ========================================================================== */

const LAST_RESORT_HTML = [
  '<!doctype html>',
  '<html lang="en"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
  '<title>Offline — TaskTick</title>',
  '<style>',
  'html{color-scheme:light dark}',
  'body{margin:0;min-height:100dvh;display:grid;place-items:center;padding:24px;',
  'font:17px/1.4 -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif;',
  'background:#f2f2f7;color:#000;text-align:center}',
  'h1{font-size:22px;margin:0 0 8px}p{margin:0 0 20px;opacity:.6}',
  'button{font:inherit;font-weight:600;padding:12px 22px;border:0;border-radius:12px;',
  'background:#0a84ff;color:#fff}',
  '@media(prefers-color-scheme:dark){body{background:#000;color:#fff}}',
  '</style></head><body><main>',
  "<h1>You're offline</h1>",
  "<p>TaskTick couldn't load its app shell. Reconnect and try again.</p>",
  '<button onclick="location.reload()">Retry</button>',
  '</main></body></html>',
].join('');
