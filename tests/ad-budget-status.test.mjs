import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startMock, mock, calls } from '../scripts/mock-api.mjs';
import { configure, get, updateAdBudgetStatus, MAX_AD_UPDATES } from '../src/core/api.js';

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

test('updateAdBudgetStatus PUTs the ads as JSON with the Bearer token and answers the body', async () => {
  const seen = serve([OK]);
  const body = await updateAdBudgetStatus([
    { adSourceId: '120210000000000001', status: 'PAUSED' },
    { adSourceId: '120210000000000002', status: 'ACTIVE', dailyBudget: 50 },
  ]);
  assert.deepEqual(body, OK);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].href, `${URL}/ads/budget-status`);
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
  await updateAdBudgetStatus([{ adSourceId: '1', status: 'ACTIVE', dailyBudget: null, name: 'Ad set', cost: 3 }]);
  assert.deepEqual(JSON.parse(seen[0].init.body), { ads: [{ adSourceId: '1', status: 'ACTIVE' }] });
});

test('with an account the update goes to that client account', async () => {
  const seen = serve([OK]);
  await updateAdBudgetStatus([{ adSourceId: '1', status: 'PAUSED' }], { account: 'client-1' });
  assert.equal(seen[0].init.headers['Accessible-Account-Id'], 'client-1');
  await assert.rejects(updateAdBudgetStatus([{ adSourceId: '1', status: 'PAUSED' }], { account: 'a/b' }), (err) => err.code === 'bad_request');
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
    await assert.rejects(updateAdBudgetStatus(ads), (err) => err.code === 'bad_request' && err.message === message, message);
  }
  assert.equal(seen.length, 0);
});

test('exactly the maximum is sent in one request', async () => {
  const seen = serve([OK]);
  await updateAdBudgetStatus(Array.from({ length: MAX_AD_UPDATES }, (_, i) => ({ adSourceId: String(i), status: 'PAUSED' })));
  assert.equal(JSON.parse(seen[0].init.body).ads.length, MAX_AD_UPDATES);
});

test('a 400 from HYROS carries its message; a 403 is forbidden', async () => {
  serve([{ status: 400, body: { result: 'ERROR', message: ['Only Meta ad sources can be updated: 9'] } }]);
  await assert.rejects(updateAdBudgetStatus([{ adSourceId: '9', status: 'PAUSED' }]),
    (err) => !err.code && err.detail === 'Only Meta ad sources can be updated: 9');
  serve([{ status: 403, body: { result: 'ERROR', message: ['This credential can only read.'] } }]);
  await assert.rejects(updateAdBudgetStatus([{ adSourceId: '1', status: 'PAUSED' }]),
    (err) => err.code === 'forbidden' && err.detail === 'This credential can only read.');
});

test('a 401 gets a new token and sends the same update once more', async () => {
  const invalidated = [];
  const seen = serve([{ status: 401, body: 'Unauthorized' }, OK], { markInvalid: (t) => invalidated.push(t) });
  await updateAdBudgetStatus([{ adSourceId: '1', status: 'ACTIVE', dailyBudget: 20 }]);
  assert.deepEqual(invalidated, ['tok-1']);
  assert.deepEqual(seen.map((s) => [s.init.method, s.init.headers.authorization]), [['PUT', 'Bearer tok-1'], ['PUT', 'Bearer tok-2']]);
  assert.equal(seen[1].init.body, seen[0].init.body);
});

test('two identical updates in flight are two requests, never one shared answer', async () => {
  const seen = serve([OK]);
  const ads = [{ adSourceId: '1', status: 'PAUSED' }];
  await Promise.all([updateAdBudgetStatus(ads), updateAdBudgetStatus(ads)]);
  assert.equal(seen.length, 2);
});

test('the write is not a read path: get() refuses it before any request', async () => {
  const seen = serve([OK]);
  await assert.rejects(get('/ads/budget-status'), (err) => err.code === 'not_allowed');
  assert.equal(seen.length, 0);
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
  const body = await updateAdBudgetStatus([{ adSourceId: 'as-1', status: 'PAUSED' }, { adSourceId: 'as-2', status: 'ACTIVE', dailyBudget: 40 }]);
  assert.equal(body.result, 'OK');
  assert.match(body.request_id, /^mock-ad-update-\d+$/);
  assert.deepEqual(calls.map((c) => [c.method, c.path]), [['PUT', '/ads/budget-status']]);
  assert.deepEqual(mock.adUpdates, [{ adSourceId: 'as-1', status: 'PAUSED' }, { adSourceId: 'as-2', status: 'ACTIVE', dailyBudget: 40 }]);
});

test('mock: an ad, an unknown id or another platform is a 400 with HYROS words, and nothing is kept', async () => {
  wireMock();
  const refused = (ads, message) => assert.rejects(updateAdBudgetStatus(ads), (err) => !err.code && err.detail === message, message);
  await refused([{ adSourceId: 'as-1', status: 'PAUSED' }, { adSourceId: 'ad-1', status: 'PAUSED' }], 'Ad sources not found: ad-1');
  await refused([{ adSourceId: '9002-1', status: 'PAUSED' }], 'Only Meta ad sources can be updated: 9002-1');
  assert.deepEqual(mock.adUpdates, []);
});

test('mock: every invalid item is listed in one 400, the way HYROS validates the request whole', async () => {
  wireMock();
  const answer = await fetch(`${mockUrl}/ads/budget-status`, {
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

test('mock: any other write is refused as HYROS refuses the dashboard credential', async () => {
  wireMock();
  for (const [method, path] of [['POST', '/ads/budget-status'], ['PUT', '/sources'], ['DELETE', '/leads']]) {
    const answer = await fetch(`${mockUrl}${path}`, { method, headers: { authorization: 'Bearer tok' } });
    assert.equal(answer.status, 403, `${method} ${path}`);
  }
});

test('mock: the write takes the client account, the injected failures and the 401 like the reads', async () => {
  wireMock();
  await updateAdBudgetStatus([{ adSourceId: 'as-1', status: 'PAUSED' }], { account: 'client-1' });
  assert.equal(calls[0].account, 'client-1');
  await assert.rejects(updateAdBudgetStatus([{ adSourceId: 'as-1', status: 'PAUSED' }], { account: 'client-2' }), (err) => err.code === 'forbidden');
  mock.failNext({ path: '/ads/budget-status', status: 403, body: { result: 'ERROR', message: ['This credential can only read.'] } });
  await assert.rejects(updateAdBudgetStatus([{ adSourceId: 'as-1', status: 'PAUSED' }]), (err) => err.code === 'forbidden');
  const dead = await fetch(`${mockUrl}/ads/budget-status`, { method: 'PUT', headers: { authorization: 'Bearer dead-token' }, body: '{}' });
  assert.equal(dead.status, 401);
});
