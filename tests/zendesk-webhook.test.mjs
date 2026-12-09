import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createJobRunner, ledgerStore } from '../src/integrations/zendesk-jobs.mjs';
import { COMPLETION_TAG } from '../src/integrations/zendesk-tickets.mjs';
import { createWebhookServer, signWebhook, verifyWebhook } from '../src/integrations/zendesk-webhook.mjs';

// Zendesk's documented static secret for testing signatures.
const SECRET = 'dGhpc19zZWNyZXRfaXNfZm9yX3Rlc3Rpbmdfb25seQ==';
const MESSAGE = 'Hello,\n\nTest task completed.';
const REQUESTER = '111';
const quiet = () => {};

test('signature verification: valid, tampered, wrong secret, stale, missing', () => {
  const ts = new Date().toISOString();
  const body = '{"ticket_id":"42"}';
  const signature = signWebhook(SECRET, ts, body);
  assert.ok(verifyWebhook(SECRET, { signature, timestamp: ts, rawBody: body }).ok);
  assert.equal(verifyWebhook(SECRET, { signature, timestamp: ts, rawBody: '{"ticket_id":"43"}' }).ok, false);
  assert.equal(verifyWebhook('other', { signature, timestamp: ts, rawBody: body }).ok, false);
  const old = new Date(Date.now() - 2 * 3600_000).toISOString();
  assert.equal(verifyWebhook(SECRET, { signature: signWebhook(SECRET, old, body), timestamp: old, rawBody: body }).ok, false);
  assert.equal(verifyWebhook(SECRET, { timestamp: ts, rawBody: body }).ok, false);
});

async function startReceiver() {
  const received = [];
  const server = createWebhookServer({ secret: SECRET, path: '/zendesk/webhook', onTicket: (id) => received.push(id), log: quiet });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/zendesk/webhook`;
  const post = (body, { sign = true, secret = SECRET } = {}) => {
    const ts = new Date().toISOString();
    const headers = { 'Content-Type': 'application/json' };
    if (sign) Object.assign(headers, { 'X-Zendesk-Webhook-Signature': signWebhook(secret, ts, body), 'X-Zendesk-Webhook-Signature-Timestamp': ts });
    return fetch(url, { method: 'POST', headers, body });
  };
  return { received, post, url, close: () => new Promise((r) => server.close(r)) };
}

test('receiver accepts only signed POSTs with a numeric ticket_id', async () => {
  const r = await startReceiver();
  try {
    assert.equal((await r.post('{"ticket_id":"42"}')).status, 202);
    assert.equal((await r.post('{"ticket_id":"42"}', { sign: false })).status, 401);
    assert.equal((await r.post('{"ticket_id":"42"}', { secret: 'wrong' })).status, 401);
    assert.equal((await r.post('{"ticket_id":"abc"}')).status, 400);
    assert.equal((await r.post('x'.repeat(20_000))).status, 413);
    assert.equal((await fetch(r.url)).status, 405);
    assert.equal((await fetch(r.url.replace('/zendesk/webhook', '/other'), { method: 'POST' })).status, 404);
    assert.deepEqual(r.received, ['42']);
  } finally { await r.close(); }
});

// Minimal simulated Zendesk ticket API (same semantics as tests/zendesk-tickets.test.mjs).
async function fakeZendesk({ requester = Number(REQUESTER), failPuts = 0 } = {}) {
  const state = { ticket: { id: 42, subject: 'T', status: 'new', requester_id: requester, tags: [], updated_at: 't0' }, comments: [], puts: 0 };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const send = (status, obj) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
    if (req.method === 'GET' && req.url === '/api/v2/tickets/42.json') return send(200, { ticket: state.ticket });
    if (req.method === 'GET' && req.url === '/api/v2/tickets/42/comments.json') return send(200, { comments: state.comments, next_page: null });
    if (req.method === 'PUT' && req.url === '/api/v2/tickets/42.json') {
      state.puts += 1;
      if (state.puts <= failPuts) return send(503, {});
      const { ticket: u } = JSON.parse(raw);
      state.comments.push({ public: true, plain_body: `${u.comment.body} \n Signature` });
      state.ticket = { ...state.ticket, status: u.status, tags: u.tags, updated_at: `t${state.puts}` };
      return send(200, { ticket: state.ticket });
    }
    send(404, {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { state, cfg: { baseUrl: `http://127.0.0.1:${server.address().port}` }, close: () => new Promise((r) => server.close(r)) };
}

async function setupRunner(zdOpts, taskImpl) {
  const zd = await fakeZendesk(zdOpts);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zd-jobs-'));
  const ledger = ledgerStore(path.join(dir, 'jobs.json'));
  let taskRuns = 0;
  const tasks = { t: async (ctx) => { taskRuns += 1; return taskImpl(ctx); } };
  const make = () => createJobRunner({
    cfg: zd.cfg, getRecord: async () => ({ access_token: 'at', scope: 'tickets:read tickets:write' }), ledger,
    allowedRequesterId: REQUESTER, message: MESSAGE, solveFields: { type: null, customFields: [] }, taskName: 't', tasks, log: quiet,
  });
  return { zd, ledger, make, runs: () => taskRuns, cleanup: async () => { await zd.close(); await fs.rm(dir, { recursive: true, force: true }); } };
}

test('verified task -> one reply + Solved; duplicate webhooks never rerun the task', async () => {
  const t = await setupRunner({}, async () => ({ verified: true, summary: 'ok' }));
  try {
    const runner = t.make();
    await Promise.all([runner.enqueue('42'), runner.enqueue('42'), runner.enqueue('42')]);
    assert.equal(t.runs(), 1);
    assert.equal(t.zd.state.puts, 1);
    assert.equal(t.zd.state.ticket.status, 'solved');
    assert.ok(t.zd.state.ticket.tags.includes(COMPLETION_TAG));
    assert.equal((await t.ledger.get('42')).state, 'completed');
    await t.make().enqueue('42'); // fresh process, same ledger
    assert.equal(t.runs(), 1);
  } finally { await t.cleanup(); }
});

test('failed or unverified task leaves the ticket unsolved with no reply', async () => {
  for (const impl of [async () => ({ verified: false, summary: 'no' }), async () => { throw new Error('boom'); }]) {
    const t = await setupRunner({}, impl);
    try {
      await t.make().enqueue('42');
      assert.equal(t.zd.state.puts, 0);
      assert.equal(t.zd.state.ticket.status, 'new');
      assert.equal((await t.ledger.get('42')).state, 'failed');
      await t.make().enqueue('42');
      assert.equal(t.runs(), 1); // not retried automatically
    } finally { await t.cleanup(); }
  }
});

test('other requester: task is never run', async () => {
  const t = await setupRunner({ requester: 999 }, async () => ({ verified: true }));
  try {
    await t.make().enqueue('42');
    assert.equal(t.runs(), 0);
    assert.equal(t.zd.state.puts, 0);
    assert.equal((await t.ledger.get('42')).state, 'refused');
  } finally { await t.cleanup(); }
});

test('reply failure keeps the verified task; a retry only sends the reply', async () => {
  const t = await setupRunner({ failPuts: 1 }, async () => ({ verified: true, summary: 'ok' }));
  try {
    await t.make().enqueue('42');
    assert.equal((await t.ledger.get('42')).state, 'task_succeeded');
    assert.equal(t.zd.state.ticket.status, 'new');
    await t.make().enqueue('42');
    assert.equal(t.runs(), 1);
    assert.equal((await t.ledger.get('42')).state, 'completed');
    assert.equal(t.zd.state.comments.length, 1);
  } finally { await t.cleanup(); }
});

test('a task interrupted mid-run is marked interrupted and not rerun', async () => {
  const t = await setupRunner({}, async () => ({ verified: true }));
  try {
    await t.ledger.set('42', { state: 'running', task: 't' });
    const runner = t.make();
    await runner.markInterrupted();
    await runner.enqueue('42');
    assert.equal(t.runs(), 0);
    assert.equal((await t.ledger.get('42')).state, 'interrupted');
    assert.equal(t.zd.state.puts, 0);
  } finally { await t.cleanup(); }
});
