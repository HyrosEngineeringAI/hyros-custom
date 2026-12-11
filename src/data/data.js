/**
 * The data API views see as `ctx.data`. It is the only way a view reaches
 * HYROS: views never import the API client, the auth module or call fetch.
 *
 * Getters cache their promise for the life of the page, so three views asking
 * for the account cost one call. A failed promise is dropped from the cache
 * so the next ask tries again. Nothing is stored outside memory.
 *
 * One instance reads one account: the token's own, or with `accountId` one of
 * the client accounts an agency can read (`account().clients`). Every call it
 * makes carries that id, so a render that started before the user switched
 * accounts keeps reading the account it started on.
 *
 *   account()     GET /user-info, normalized, with the offset of the newest lead's date (GET /leads)
 *   adAccounts()  { rows: [{ id, name, type }], truncated }
 *   sources()     { rows, truncated } with the raw source rows
 *   stages()      raw stage rows
 *   call / paged / pagedInfo   passthrough to the API client for any other read path:
 *                 call(path, params) is the body as sent, paged/pagedInfo walk `pageId`
 *   report(configuration, { signal })  generate a report and poll it every 3 s, at most ~2 min:
 *                 the report `{ rows, totals, totalRows }`, or a rejection carrying FAILED or
 *                 EXPIRED and the server's message
 *   platformAds(adSourceIds)  GET /ads/platform: status, daily budget and today's spend of up to 50
 *                 Meta ad sets, live from Meta. Never cached: call it again to see a change
 *   updatePlatformAds(ads)  PUT /ads/platform: set ACTIVE or PAUSED, and optionally the daily
 *                 budget, of up to 50 Meta ad sets. The one write: OK means sent to Meta, not
 *                 applied; read them back with platformAds to confirm
 *   cached(key, loader)        a view's own memo: `loader()` once per key until invalidate()
 *   peek(key)                  the promise cached() holds for `key`, or undefined; never loads
 *   invalidate(key?)           drop one cached getter, or all of them (memos included)
 *   connection()               { base, viaFallback }: the API host the next call goes to and
 *                              whether it is a fallback (CDN) host; null when the client cannot say
 *   accountId                  the client account this instance reads, null for the token's own
 *   now()                      the clock views should use
 */
export function createData({ api: client, accountId = null, now = () => new Date() }) {
  const cache = new Map();
  const api = accountId ? scoped(client, accountId) : client;

  function once(key, load) {
    if (!cache.has(key)) {
      const promise = load();
      cache.set(key, promise);
      promise.catch(() => {
        if (cache.get(key) === promise) cache.delete(key);
      });
    }
    return cache.get(key);
  }

  const summary = (list) => (Array.isArray(list) ? list : []).map((a) => ({
    accountId: a.accountId || null,
    email: a.email || null,
    company: a.companyName || null,
    status: a.status || null,
  }));
  // `active` is false for a client account HYROS will not let the token read (blocked, unpaid, onboarding);
  // null when HYROS did not say, which older servers do not.
  const clients = (list) => summary(list).map((c, i) => ({ ...c, active: typeof list[i].active === 'boolean' ? list[i].active : null }));

  return {
    account: () => once('account', async () => {
      const [info, newest] = await Promise.all([
        api.get('/user-info'),
        // HYROS prints every lead date with the offset it applies to dates sent without one: the
        // account's zone with today's daylight saving. GET /user-info only has the offset saved in the
        // settings, which for a zone with daylight saving is its standard offset all year, so the
        // newest lead's date says which offset HYROS uses. No lead, or no access to leads: the saved one.
        api.get('/leads', { pageSize: 1 }).catch(() => null),
      ]);
      const user = info?.result;
      const saved = user?.userProfile?.timezone || null;
      return {
        email: user?.userProfile?.email || null,
        // The offset of the newest lead's date ("+02:00"), else the saved value raw: the API types it
        // as a free string ("-05:00", "UTC", "America/New_York"); dates.js parses it when a view needs it.
        timezone: isoOffset(newest?.result?.[0]?.creationDate) || saved,
        savedTimezone: saved,
        currency: user?.trueTrackingData?.OUTBOUND_CURRENCY || 'USD',
        attributionWindowDefault: Number(user?.trueTrackingData?.LEAD_ATTRIBUTION_TIMEFRAME) || null,
        // Agency relationships: who manages this account, and which client accounts it can operate on.
        managedBy: summary(user?.allowedAccounts),
        clients: clients(user?.accessibleAccounts),
        raw: user,
      };
    }),

    adAccounts: () => once('adAccounts', async () => {
      const page = await api.getPagedInfo('/ad-accounts', {}, { maxPages: 4, pageSize: 250 });
      return {
        rows: page.rows.map((a) => ({ id: String(a.id), name: a.name, type: a.type })),
        truncated: Boolean(page.truncated),
      };
    }),

    sources: () => once('sources', async () => {
      // Both flags default to true on the API: say what this list wants.
      const page = await api.getPagedInfo('/sources',
        { includeOrganic: true, includeDisregarded: false },
        { maxPages: 40, pageSize: 250 });
      return { rows: page.rows, truncated: Boolean(page.truncated) };
    }),

    stages: () => once('stages', () => api.getPaged('/stages', {}, { maxPages: 1, pageSize: 250 })),

    call: (path, params, opts) => api.get(path, params, opts),
    paged: (path, params, opts) => api.getPaged(path, params, opts),
    pagedInfo: (path, params, opts) => api.getPagedInfo(path, params, opts),
    // POST /reports/generate, then GET /reports/poll/<id> until it is done (api.js runReport).
    report: (configuration, opts) => api.runReport(configuration, opts),
    // GET /ads/platform (api.js getPlatformAds). Not cached: it is how a view confirms an update.
    platformAds: (adSourceIds, opts) => api.getPlatformAds(adSourceIds, opts),
    // PUT /ads/platform (api.js updatePlatformAds). Nothing cached changes: no getter caches a status or a budget.
    updatePlatformAds: (ads, opts) => api.updatePlatformAds(ads, opts),

    // Prefixed so a view key can never shadow a getter.
    cached: (key, loader) => once(`view:${key}`, loader),
    // Read another view's memo without starting (or caching) a load of your own.
    peek: (key) => cache.get(`view:${key}`),

    invalidate(key) {
      if (key === undefined) cache.clear();
      else cache.delete(key);
    },

    connection: () => (typeof api.connection === 'function' ? api.connection() : null),

    /** The client account this instance reads, or null for the token's own. */
    accountId,

    now,
  };
}

/** The API client with `account` added to the options of every call. */
function scoped(api, account) {
  const opts = (o) => ({ ...o, account });
  return {
    get: (path, params, o) => api.get(path, params, opts(o)),
    getPaged: (path, params, o) => api.getPaged(path, params, opts(o)),
    getPagedInfo: (path, params, o) => api.getPagedInfo(path, params, opts(o)),
    runReport: (configuration, o) => api.runReport(configuration, opts(o)),
    getPlatformAds: (adSourceIds, o) => api.getPlatformAds(adSourceIds, opts(o)),
    updatePlatformAds: (ads, o) => api.updatePlatformAds(ads, opts(o)),
    connection: () => (typeof api.connection === 'function' ? api.connection() : null),
  };
}

/** The offset an ISO date-time ends with ('2026-08-24T17:14:34+02:00' -> '+02:00', 'Z' -> '+00:00'), or null. */
function isoOffset(value) {
  const raw = String(value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(raw)) return null;
  if (raw.endsWith('Z')) return '+00:00';
  const m = /([+-]\d{2}):?(\d{2})$/.exec(raw);
  return m ? `${m[1]}:${m[2]}` : null;
}
