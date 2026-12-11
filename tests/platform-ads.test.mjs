import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startMock, mock, calls } from '../scripts/mock-api.mjs';
import { configure, get, getPlatformAds, updatePlatformAds, MAX_AD_UPDATES } from '../src/core/api.js';

const URL = 'https://api.test/api/v1.0';
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

/** Answers each request with the next of `answers` (status 200 unless given) and records it. */
function serve(answers, { markInvalid = () => {} } = {}) {
  const seen = [];
  let i = 0;
  let token = 0;
  globalThis.fetch = async (href, init) => {
    seen.push({ href, init });
    const a = answers[Math.min(i++, answers.length - 1)];
    const body = typeof a.body === 'string' ? a.body : JSON.stringify(a.body ?? a);
    return new Response(body, { status: a.status || 200 });
  };
  configure({ url: URL, getToken: async () => `tok-${++token}`, markInvalid, rateLimitWaitsMs: [0, 0] });
  return seen;
}

const OK = { result: 'OK', request_id: 'r1' };

test('updatePlatformAds PUTs the ads as JSON with the Bearer token and answers the body', async () => {
  const seen = serve([OK]);
  const body = await updatePlatformAds([
    { adSourceId: '120210000000000001', status: 'PAUSED' },
    { adSourceId: '120210000000000002', status: 'ACTIVE', dailyBudget: 50 },
  ]);
  assert.deepEqual(body, OK);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].href, `${URL}/ads/platform`);
  assert.equal(seen[0].init.method, 'PUT');
  assert.equal(seen[0].init.headers.authorization, 'Bearer tok-1');
  assert.equal(seen[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(seen[0].init.body), {
    ads: [
      { adSourceId: '120210000000000001', status: 'PAUSED' },
      { adSourceId: '120210000000000002', status: 'ACTIVE', dailyBudget: 50 },
    ],
  });
});

test('only the three fields are sent: HYROS rejects unknown ones, and a null budget is left out', async () => {
  const seen = serve([OK]);
  await updatePlatformAds([{ adSourceId: '1', status: 'ACTIVE', dailyBudget: null, name: 'Ad set', cost: 3 }]);
  assert.deepEqual(JSON.parse(seen[0].init.body), { ads: [{ adSourceId: '1', status: 'ACTIVE' }] });
});

test('with an account the update goes to that client account', async () => {
  const seen = serve([OK]);
  await updatePlatformAds([{ adSourceId: '1', status: 'PAUSED' }], { account: 'client-1' });
  assert.equal(seen[0].init.headers['Accessible-Account-Id'], 'client-1');
  await assert.rejects(updatePlatformAds([{ adSourceId: '1', status: 'PAUSED' }], { account: 'a/b' }), (err) => err.code === 'bad_request');
  assert.equal(seen.length, 1);
});

test('bad updates fail bad_request before any request, worded as HYROS words them', async () => {
  const seen = serve([OK]);
  const tooMany = Array.from({ length: MAX_AD_UPDATES + 1 }, (_, i) => ({ adSourceId: String(i), status: 'PAUSED' }));
  const cases = [
    [undefined, 'Missing required field: ads'],
    [[], 'Missing required field: ads'],
    [tooMany, `The maximum number of ads to be provided for update is ${MAX_AD_UPDATES}`],
    [[null], 'Missing required field: ads[0]'],
    [[{ status: 'PAUSED' }], 'Missing required field: ads[0].adSourceId'],
    [[{ adSourceId: '  ', status: 'PAUSED' }], 'Missing required field: ads[0].adSourceId'],
    [[{ adSourceId: 1, status: 'PAUSED' }], 'Missing required field: ads[0].adSourceId'],
    [[{ adSourceId: '1', status: 'PAUSED' }, { adSourceId: '2' }], "Invalid ads[1].status 'undefined'. Accepted values: ACTIVE, PAUSED"],
    [[{ adSourceId: '1', status: 'paused' }], "Invalid ads[0].status 'paused'. Accepted values: ACTIVE, PAUSED"],
    [[{ adSourceId: '1', status: 'DELETED' }], "Invalid ads[0].status 'DELETED'. Accepted values: ACTIVE, PAUSED"],
    [[{ adSourceId: '1', status: 'ACTIVE', dailyBudget: 0 }], 'ads[0].dailyBudget must be greater than zero'],
    [[{ adSourceId: '1', status: 'ACTIVE', dailyBudget: -5 }], 'ads[0].dailyBudget must be greater than zero'],
    [[{ adSourceId: '1', status: 'ACTIVE', dailyBudget: '50' }], 'ads[0].dailyBudget must be greater than zero'],
    [[{ adSourceId: '1', status: 'ACTIVE', dailyBudget: Number.NaN }], 'ads[0].dailyBudget must be greater than zero'],
  ];
  for (const [ads, message] of cases) {
    await assert.rejects(updatePlatformAds(ads), (err) => err.code === 'bad_request' && err.message === message, message);
  }
  assert.equal(seen.length, 0);
});

test('exactly the maximum is sent in one request', async () => {
  const seen = serve([OK]);
  await updatePlatformAds(Array.from({ length: MAX_AD_UPDATES }, (_, i) => ({ adSourceId: String(i), status: 'PAUSED' })));
  assert.equal(JSON.parse(seen[0].init.body).ads.length, MAX_AD_UPDATES);
});

test('a 400 from HYROS carries its message; a 403 is forbidden', async () => {
  serve([{ status: 400, body: { result: 'ERROR', message: ['Only Meta ad sources are supported: 9'] } }]);
  await assert.rejects(updatePlatformAds([{ adSourceId: '9', status: 'PAUSED' }]),
    (err) => !err.code && err.detail === 'Only Meta ad sources are supported: 9');
  serve([{ status: 403, body: { result: 'ERROR', message: ['This credential can only read.'] } }]);
  await assert.rejects(updatePlatformAds([{ adSourceId: '1', status: 'PAUSED' }]),
    (err) => err.code === 'forbidden' && err.detail === 'This credential can only read.');
});

test('a 401 gets a new token and sends the same update once more', async () => {
  const invalidated = [];
  const seen = serve([{ status: 401, body: 'Unauthorized' }, OK], { markInvalid: (t) => invalidated.push(t) });
  await updatePlatformAds([{ adSourceId: '1', status: 'ACTIVE', dailyBudget: 20 }]);
  assert.deepEqual(invalidated, ['tok-1']);
  assert.deepEqual(seen.map((s) => [s.init.method, s.init.headers.authorization]), [['PUT', 'Bearer tok-1'], ['PUT', 'Bearer tok-2']]);
  assert.equal(seen[1].init.body, seen[0].init.body);
});

test('two identical updates in flight are two requests, never one shared answer', async () => {
  const seen = serve([OK]);
  const ads = [{ adSourceId: '1', status: 'PAUSED' }];
  await Promise.all([updatePlatformAds(ads), updatePlatformAds(ads)]);
  assert.equal(seen.length, 2);
});

test('the old /ads/budget-status path is not one the dashboard may call', async () => {
  const seen = serve([OK]);
  await assert.rejects(get('/ads/budget-status'), (err) => err.code === 'not_allowed');
  assert.equal(seen.length, 0);
});

/* ---------------- getPlatformAds: GET /ads/platform ---------------- */

const PLATFORM_ROWS = [
  { adSourceId: '2', status: 'PAUSED', dailyBudget: null, todaySpend: 0, currency: 'USD' },
  { adSourceId: '1', status: 'ACTIVE', dailyBudget: 25, todaySpend: 3.1, currency: 'USD' },
];

test('getPlatformAds GETs the ids as one comma-separated parameter and answers the rows', async () => {
  const seen = serve([{ result: PLATFORM_ROWS, request_id: 'r2' }]);
  const rows = await getPlatformAds(['2', '1']);
  assert.deepEqual(rows, PLATFORM_ROWS);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].href, `${URL}/ads/platform?adSourceIds=2%2C1`);
  assert.equal(seen[0].init.method ?? 'GET', 'GET');
  assert.equal(seen[0].init.headers.authorization, 'Bearer tok-1');
});

test('getPlatformAds asks for a repeated id once, as HYROS reads it once', async () => {
  const seen = serve([{ result: [] }]);
  await getPlatformAds(['1', '2', '1']);
  assert.equal(new globalThis.URL(seen[0].href).searchParams.get('adSourceIds'), '1,2');
});

test('getPlatformAds: bad ids fail bad_request before any request', async () => {
  const seen = serve([{ result: [] }]);
  const tooMany = Array.from({ length: MAX_AD_UPDATES + 1 }, (_, i) => String(i));
  const cases = [
    [undefined, 'Missing required parameter: adSourceIds'],
    [[], 'Missing required parameter: adSourceIds'],
    [['1', ''], 'Invalid adSourceIds: every id must be a non-empty string'],
    [['1', 2], 'Invalid adSourceIds: every id must be a non-empty string'],
    [tooMany, `The maximum number of adSourceIds to be provided is ${MAX_AD_UPDATES}`],
    [['a,b'], 'adSourceIds cannot hold a comma: a,b'],
  ];
  for (const [ids, message] of cases) {
    await assert.rejects(getPlatformAds(ids), (err) => err.code === 'bad_request' && err.message === message, message);
  }
  assert.equal(seen.length, 0);
});

test('getPlatformAds: exactly the maximum after removing repeats is one request', async () => {
  const seen = serve([{ result: [] }]);
  const ids = Array.from({ length: MAX_AD_UPDATES }, (_, i) => String(i));
  await getPlatformAds([...ids, ...ids]);
  assert.equal(seen.length, 1);
});

test('getPlatformAds reads a client account, and carries a failed Meta read as HYROS words it', async () => {
  const seen = serve([{ result: [] }]);
  await getPlatformAds(['1'], { account: 'client-1' });
  assert.equal(seen[0].init.headers['Accessible-Account-Id'], 'client-1');
  serve([{ status: 400, body: { result: 'ERROR', message: ['Could not read the ads from Meta: 3 (Ad Set Not Found)'] } }]);
  await assert.rejects(getPlatformAds(['3']), (err) => !err.code && err.detail === 'Could not read the ads from Meta: 3 (Ad Set Not Found)');
});

/* ---------------- against the mock API (what `npm run dev` serves) ---------------- */

let server;
let mockUrl;
before(async () => {
  server = await startMock(0);
  mockUrl = `http://127.0.0.1:${server.address().port}/api/v1.0`;
});
after(() => server.close());

function wireMock() {
  mock.reset();
  calls.length = 0;
  configure({ url: mockUrl, getToken: async () => 'tok', markInvalid: () => {} });
}

test('mock: a PUT of Meta ad sets answers OK, is logged with its body and kept in adUpdates', async () => {
  wireMock();
  const body = await updatePlatformAds([{ adSourceId: 'as-1', status: 'PAUSED' }, { adSourceId: 'as-2', status: 'ACTIVE', dailyBudget: 40 }]);
  assert.equal(body.result, 'OK');
  assert.match(body.request_id, /^mock-ad-update-\d+$/);
  assert.deepEqual(calls.map((c) => [c.method, c.path]), [['PUT', '/ads/platform']]);
  assert.deepEqual(mock.adUpdates, [{ adSourceId: 'as-1', status: 'PAUSED' }, { adSourceId: 'as-2', status: 'ACTIVE', dailyBudget: 40 }]);
});

test('mock: an ad, an unknown id or another platform is a 400 with HYROS words, and nothing is kept', async () => {
  wireMock();
  const refused = (ads, message) => assert.rejects(updatePlatformAds(ads), (err) => !err.code && err.detail === message, message);
  await refused([{ adSourceId: 'as-1', status: 'PAUSED' }, { adSourceId: 'ad-1', status: 'PAUSED' }], 'Ad sources not found: ad-1');
  await refused([{ adSourceId: '9002-1', status: 'PAUSED' }], 'Only Meta ad sources are supported: 9002-1');
  assert.deepEqual(mock.adUpdates, []);
});

test('mock: every invalid item is listed in one 400, the way HYROS validates the request whole', async () => {
  wireMock();
  const answer = await fetch(`${mockUrl}/ads/platform`, {
    method: 'PUT',
    headers: { authorization: 'Bearer tok', 'content-type': 'application/json' },
    body: JSON.stringify({ ads: [{ adSourceId: 'as-1', status: 'paused' }, { adSourceId: 'as-2', status: 'ACTIVE', dailyBudget: 0, name: 'x' }] }),
  });
  assert.equal(answer.status, 400);
  assert.deepEqual((await answer.json()).message, [
    "Invalid ads[0].status 'paused'. Accepted values: ACTIVE, PAUSED",
    'Unknown fields: ads[1].name',
    'ads[1].dailyBudget must be greater than zero',
  ]);
});

test('mock: GET /ads/platform reads the ad sets in the order asked, live after each update', async () => {
  wireMock();
  assert.deepEqual(await getPlatformAds(['as-3', 'as-1']), [
    { adSourceId: 'as-3', status: 'PAUSED', dailyBudget: 20, todaySpend: 0, currency: 'USD' },
    { adSourceId: 'as-1', status: 'ACTIVE', dailyBudget: 50, todaySpend: 12.4, currency: 'USD' },
  ]);
  await updatePlatformAds([{ adSourceId: 'as-3', status: 'ACTIVE', dailyBudget: 35 }, { adSourceId: 'as-1', status: 'PAUSED' }]);
  const after = await getPlatformAds(['as-3', 'as-1']);
  assert.deepEqual(after.map((ad) => [ad.adSourceId, ad.status, ad.dailyBudget]), [['as-3', 'ACTIVE', 35], ['as-1', 'PAUSED', 50]]);
  assert.deepEqual(calls.map((c) => [c.method ?? 'GET', c.path]), [['GET', '/ads/platform'], ['PUT', '/ads/platform'], ['GET', '/ads/platform']]);
});

test('mock: a budget on an ad set whose campaign holds the budget is OK, yet nothing changes on "Meta"', async () => {
  wireMock();
  const body = await updatePlatformAds([{ adSourceId: 'as-2', status: 'PAUSED', dailyBudget: 40 }]);
  assert.equal(body.result, 'OK');
  assert.deepEqual(mock.adUpdates, [{ adSourceId: 'as-2', status: 'PAUSED', dailyBudget: 40 }]);
  const [ad] = await getPlatformAds(['as-2']);
  assert.deepEqual([ad.status, ad.dailyBudget], ['ACTIVE', null]);
  await updatePlatformAds([{ adSourceId: 'as-2', status: 'PAUSED' }]);
  assert.equal((await getPlatformAds(['as-2']))[0].status, 'PAUSED');
});

test('mock: GET /ads/platform refuses ads, other platforms and missing or extra parameters as HYROS does', async () => {
  wireMock();
  const refused = (ids, message) => assert.rejects(getPlatformAds(ids), (err) => !err.code && err.detail === message, message);
  await refused(['as-1', 'ad-1'], 'Ad sources not found: ad-1');
  await refused(['9002-1'], 'Only Meta ad sources are supported: 9002-1');
  const answer = await fetch(`${mockUrl}/ads/platform?adSourceIds=as-1&fields=x`, { headers: { authorization: 'Bearer tok' } });
  assert.equal(answer.status, 400);
  const missing = await fetch(`${mockUrl}/ads/platform`, { headers: { authorization: 'Bearer tok' } });
  assert.deepEqual((await missing.json()).message, ['Missing required parameter: adSourceIds']);
});

test('mock: failNext with a method fails only the read or only the write of /ads/platform', async () => {
  wireMock();
  mock.failNext({ path: '/ads/platform', method: 'PUT', status: 403, body: { result: 'ERROR', message: ['This credential can only read.'] } });
  assert.equal((await getPlatformAds(['as-1'])).length, 1);
  await assert.rejects(updatePlatformAds([{ adSourceId: 'as-1', status: 'PAUSED' }]), (err) => err.code === 'forbidden');
});

test('mock: any other write is refused as HYROS refuses the dashboard credential', async () => {
  wireMock();
  for (const [method, path] of [['POST', '/ads/platform'], ['PUT', '/sources'], ['DELETE', '/leads']]) {
    const answer = await fetch(`${mockUrl}${path}`, { method, headers: { authorization: 'Bearer tok' } });
    assert.equal(answer.status, 403, `${method} ${path}`);
  }
});

test('mock: the write takes the client account, the injected failures and the 401 like the reads', async () => {
  wireMock();
  await updatePlatformAds([{ adSourceId: 'as-1', status: 'PAUSED' }], { account: 'client-1' });
  assert.equal(calls[0].account, 'client-1');
  await assert.rejects(updatePlatformAds([{ adSourceId: 'as-1', status: 'PAUSED' }], { account: 'client-2' }), (err) => err.code === 'forbidden');
  mock.failNext({ path: '/ads/platform', status: 403, body: { result: 'ERROR', message: ['This credential can only read.'] } });
  await assert.rejects(updatePlatformAds([{ adSourceId: 'as-1', status: 'PAUSED' }]), (err) => err.code === 'forbidden');
  const dead = await fetch(`${mockUrl}/ads/platform`, { method: 'PUT', headers: { authorization: 'Bearer dead-token' }, body: '{}' });
  assert.equal(dead.status, 401);
});
