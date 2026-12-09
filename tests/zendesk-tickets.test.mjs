import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import { COMPLETION_TAG, completeTicket, decideCompletion, parseCcList, parseSolveFields } from '../src/integrations/zendesk-tickets.mjs';

const REQUESTER = 111;
const MESSAGE = 'Hello,\n\nTest task completed.';
const WRITE = { access_token: 'at', scope: 'tickets:read tickets:write' };

// Simulated Zendesk ticket store with safe_update semantics.
async function fakeTickets({ ticket = {}, failPutAfterApply = false } = {}) {
  const state = {
    ticket: { id: 42, subject: 'Test', status: 'new', requester_id: REQUESTER, tags: ['email'], updated_at: '2026-12-05T16:35:26Z', ...ticket },
    comments: [{ id: 1, public: true, plain_body: 'original email' }],
    puts: 0,
  };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const send = (status, obj) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
    if (req.method === 'GET' && req.url === '/api/v2/tickets/42.json') return send(200, { ticket: state.ticket });
    if (req.method === 'GET' && req.url === '/api/v2/tickets/42/comments.json') return send(200, { comments: state.comments, next_page: null });
    if (req.method === 'PUT' && req.url === '/api/v2/tickets/42.json') {
      state.puts += 1;
      const { ticket: u } = JSON.parse(raw);
      state.lastPut = u;
      if (u.safe_update && u.updated_stamp !== state.ticket.updated_at) return send(409, { error: 'UpdateConflict' });
      state.comments.push({ id: state.comments.length + 1, public: u.comment.public, plain_body: `${u.comment.body} \n Agent Name\n\nTeam Signature` }); // Zendesk appends a signature
      state.ticket = { ...state.ticket, status: u.status, tags: u.tags, type: u.type ?? state.ticket.type, custom_fields: u.custom_fields ?? state.ticket.custom_fields ?? [], email_cc_ids: [...(state.ticket.email_cc_ids ?? []), ...(u.email_ccs ?? []).map((_, i) => 900 + i)], updated_at: new Date(Date.now() + state.puts * 1000).toISOString() };
      if (failPutAfterApply) return send(500, {}); // applied, but the response is lost
      return send(200, { ticket: state.ticket });
    }
    send(404, {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { state, cfg: { baseUrl: `http://127.0.0.1:${server.address().port}` }, close: () => new Promise((r) => server.close(r)) };
}

const opts = (extra = {}) => ({ allowedRequesterId: String(REQUESTER), message: MESSAGE, ...extra });
const ourReplies = (state) => state.comments.filter((c) => c.plain_body.startsWith(MESSAGE)).length;

test('decideCompletion enforces id, allowed requester, tag and status rules', () => {
  const t = { id: 42, requester_id: REQUESTER, status: 'open', tags: [] };
  assert.equal(decideCompletion(t, '42', '111').action, 'complete');
  assert.equal(decideCompletion(t, '43', '111').action, 'refuse');
  assert.equal(decideCompletion(t, '42', '').action, 'refuse');
  assert.equal(decideCompletion(t, '42', '999').action, 'refuse');
  assert.equal(decideCompletion({ ...t, tags: [COMPLETION_TAG], status: 'solved' }, '42', '111').action, 'already_done');
  assert.equal(decideCompletion({ ...t, status: 'solved' }, '42', '111').action, 'refuse');
  assert.equal(decideCompletion({ ...t, status: 'closed' }, '42', '111').action, 'refuse');
});

test('preview never writes', async () => {
  const z = await fakeTickets();
  try {
    const r = await completeTicket(z.cfg, WRITE, '42', opts());
    assert.equal(r.action, 'complete');
    assert.equal(r.applied, false);
    assert.equal(z.state.puts, 0);
  } finally { await z.close(); }
});

test('apply posts one public reply, solves, tags, verifies; a rerun sends nothing', async () => {
  const z = await fakeTickets();
  try {
    const r = await completeTicket(z.cfg, WRITE, '42', opts({ apply: true }));
    assert.equal(r.action, 'completed');
    assert.equal(z.state.ticket.status, 'solved');
    assert.ok(z.state.ticket.tags.includes(COMPLETION_TAG) && z.state.ticket.tags.includes('email'));
    assert.equal(ourReplies(z.state), 1);
    assert.equal(z.state.comments.at(-1).public, true);

    const again = await completeTicket(z.cfg, WRITE, '42', opts({ apply: true }));
    assert.equal(again.action, 'already_done');
    assert.equal(z.state.puts, 1);
    assert.equal(ourReplies(z.state), 1);
  } finally { await z.close(); }
});

test('a lost update response is not repeated on retry', async () => {
  const z = await fakeTickets({ failPutAfterApply: true });
  try {
    await assert.rejects(completeTicket(z.cfg, WRITE, '42', opts({ apply: true })), /HTTP 500/);
    const retry = await completeTicket(z.cfg, WRITE, '42', opts({ apply: true }));
    assert.equal(retry.action, 'already_done');
    assert.equal(z.state.puts, 1);
    assert.equal(ourReplies(z.state), 1);
  } finally { await z.close(); }
});

test('other requester, already-solved ticket, or missing write scope: nothing is written', async () => {
  for (const ticket of [{ requester_id: 999 }, { status: 'solved' }]) {
    const z = await fakeTickets({ ticket });
    try {
      const r = await completeTicket(z.cfg, WRITE, '42', opts({ apply: true }));
      assert.equal(r.action, 'refuse');
      assert.equal(z.state.puts, 0);
    } finally { await z.close(); }
  }
  const z = await fakeTickets();
  try {
    await assert.rejects(completeTicket(z.cfg, { access_token: 'at', scope: 'tickets:read' }, '42', opts({ apply: true })), /tickets:write/);
    assert.equal(z.state.puts, 0);
  } finally { await z.close(); }
});

test('required solve fields are parsed, sent with the reply, and verified', async () => {
  assert.throws(() => parseSolveFields({ type: 'bug' }), /SOLVE_TYPE/);
  assert.throws(() => parseSolveFields({ custom: 'System Name=others' }), /FIELD_ID=tag_value/);
  const solveFields = parseSolveFields({ type: 'Question', custom: '17537333158300=others, 29967378979356=manav_kumar' });
  assert.deepEqual(solveFields, { type: 'question', customFields: [{ id: 17537333158300, value: 'others' }, { id: 29967378979356, value: 'manav_kumar' }] });

  const z = await fakeTickets();
  try {
    const r = await completeTicket(z.cfg, WRITE, '42', opts({ apply: true, solveFields }));
    assert.equal(r.action, 'completed');
    assert.equal(z.state.ticket.type, 'question');
    assert.deepEqual(z.state.ticket.custom_fields, solveFields.customFields);
  } finally { await z.close(); }
});

test('CC list: validated, domain-limited, and sent in the same single update', async () => {
  assert.deepEqual(parseCcList(''), []);
  assert.deepEqual(parseCcList(' A@Excitel.com, b@excitel.com ,a@excitel.com'), ['a@excitel.com', 'b@excitel.com']);
  assert.throws(() => parseCcList('not-an-email'), /not a valid email/);
  assert.throws(() => parseCcList('x@gmail.com', 'excitel.com'), /outside ZENDESK_REPLY_CC_DOMAINS/);
  assert.deepEqual(parseCcList('x@excitel.com', '@Excitel.com, dl.excitel.in'), ['x@excitel.com']);

  const z = await fakeTickets();
  try {
    const ccEmails = ['a@excitel.com', 'b@excitel.com'];
    const r = await completeTicket(z.cfg, WRITE, '42', opts({ apply: true, ccEmails }));
    assert.equal(r.action, 'completed');
    assert.equal(r.ccWarning, null);
    assert.equal(z.state.puts, 1);
    assert.deepEqual(z.state.lastPut.email_ccs, [{ user_email: 'a@excitel.com', action: 'put' }, { user_email: 'b@excitel.com', action: 'put' }]);
    assert.equal(z.state.lastPut.status, 'solved');
  } finally { await z.close(); }
});
