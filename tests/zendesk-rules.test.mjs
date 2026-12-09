import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createJobRunner, ledgerStore } from '../src/integrations/zendesk-jobs.mjs';
import { loadRules, matchRule, validateRules } from '../src/integrations/zendesk-rules.mjs';
import { COMPLETION_TAG } from '../src/integrations/zendesk-tickets.mjs';

const RULES = await loadRules(new URL('../config/zendesk-rules.json', import.meta.url));
const MSG91_BODY = 'Hi there,\n\nWe are writing to alert you that your MSG91 SMS API has Failed due to error code code:311 for your MSG91 account "shakkiboy".\n\nBest regards,\nTeam MSG91!';
const msg91Ticket = (overrides = {}) => ({
  id: 42, status: 'new', requester_id: 999, tags: [], updated_at: 't0', priority: null, type: null, assignee_id: 555, custom_fields: [],
  subject: 'Alert for Failed SMS API | MSG91', description: MSG91_BODY,
  via: { channel: 'email', source: { from: { address: 'no-reply@msg91.com' }, to: { address: 'software.hq@excitel.com' } } }, ...overrides,
});

test('the checked-in MSG91 rule loads with the agreed reply fields', () => {
  assert.equal(RULES.length, 1);
  const [rule] = RULES;
  assert.equal(rule.name, 'msg91-failed-sms-alert');
  assert.deepEqual(rule.ccEmails, ['software.hq@excitel.in']);
  assert.deepEqual(rule.solveFields, {
    type: 'task', priority: 'low', assigneeId: 11124369388316,
    customFields: [{ id: 17537333158300, value: 'msg91' }, { id: 29967378979356, value: 'manav_kumar' }],
  });
  assert.match(rule.message, /closed automatically/);
});

test('rules match only the exact sender, subject and body phrase of an email ticket', () => {
  assert.equal(matchRule(msg91Ticket(), RULES)?.name, 'msg91-failed-sms-alert');
  assert.equal(matchRule(msg91Ticket({ subject: '  alert for failed SMS API |  MSG91 ' }), RULES)?.name, 'msg91-failed-sms-alert');
  const misses = [
    msg91Ticket({ via: { channel: 'email', source: { from: { address: 'no-reply@msg91.co' } } } }),
    msg91Ticket({ via: { channel: 'web', source: { from: { address: 'no-reply@msg91.com' } } } }),
    msg91Ticket({ subject: 'Re: Alert for Failed SMS API | MSG91' }),
    msg91Ticket({ description: 'Please call me about MSG91.' }),
  ];
  for (const ticket of misses) assert.equal(matchRule(ticket, RULES), null);
});

test('invalid rule files are rejected with the rule name', () => {
  const good = { name: 'x-alert', match: { from: 'a@b.com', subject: 'S', bodyIncludes: 'long enough phrase' }, reply: 'R' };
  assert.throws(() => validateRules({}), /"rules" list/);
  assert.throws(() => validateRules({ rules: [{ ...good, name: 'Bad Name' }] }), /needs a name/);
  assert.throws(() => validateRules({ rules: [good, good] }), /duplicate/);
  assert.throws(() => validateRules({ rules: [{ ...good, match: { ...good.match, from: '*@b.com,c@d.com' } }] }), /one exact sender/);
  assert.throws(() => validateRules({ rules: [{ ...good, match: { ...good.match, bodyIncludes: 'short' } }] }), /at least 10/);
  assert.throws(() => validateRules({ rules: [{ ...good, solve: { type: 'bug' } }] }), /solve.type/);
  assert.throws(() => validateRules({ rules: [{ ...good, solve: { priority: 'p1' } }] }), /solve.priority/);
  assert.throws(() => validateRules({ rules: [{ ...good, solve: { fields: { abc: 'x' } } }] }), /numeric field IDs/);
  assert.throws(() => validateRules({ rules: [{ ...good, cc: ['not-an-email'] }] }), /x-alert/);
});

// Stand-in Zendesk that stores what a ticket update sets. dropPriority simulates a field that does not persist.
async function fakeZendesk(ticket, { dropPriority = false } = {}) {
  const state = { ticket, comments: [], puts: 0 };
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const send = (status, obj) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
    if (req.method === 'GET' && req.url === '/api/v2/tickets/42.json') return send(200, { ticket: state.ticket });
    if (req.method === 'GET' && req.url === '/api/v2/tickets/42/comments.json') return send(200, { comments: state.comments, next_page: null });
    if (req.method === 'PUT' && req.url === '/api/v2/tickets/42.json') {
      state.puts += 1;
      const { ticket: u } = JSON.parse(raw);
      state.last = u;
      state.comments.push({ public: u.comment.public, plain_body: `${u.comment.body}\n\nManav Kumar\nBusiness Software Support` });
      state.ticket = {
        ...state.ticket, status: u.status, type: u.type, priority: dropPriority ? state.ticket.priority : u.priority, assignee_id: u.assignee_id,
        custom_fields: u.custom_fields, tags: u.tags, email_cc_ids: (u.email_ccs ?? []).map((_, i) => 700 + i), updated_at: `t${state.puts}`,
      };
      return send(200, { ticket: state.ticket });
    }
    send(404, {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { state, cfg: { baseUrl: `http://127.0.0.1:${server.address().port}` }, close: () => new Promise((r) => server.close(r)) };
}

async function setup(ticket, opts) {
  const zd = await fakeZendesk(ticket, opts);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zd-rules-'));
  const ledger = ledgerStore(path.join(dir, 'jobs.json'));
  const logs = [];
  let taskRuns = 0;
  const make = () => createJobRunner({
    cfg: zd.cfg, getRecord: async () => ({ access_token: 'at', scope: 'tickets:read tickets:write' }), ledger,
    allowedRequesterId: '111', message: 'Default task reply', solveFields: { type: 'question', customFields: [] },
    taskName: 'echo', tasks: { echo: async () => { taskRuns += 1; return { verified: true, summary: 'ran' }; } }, rules: RULES, log: (m) => logs.push(m),
  });
  return { zd, ledger, make, logs, taskRuns: () => taskRuns, cleanup: async () => { await zd.close(); await fs.rm(dir, { recursive: true, force: true }); } };
}

test('an MSG91 alert from a non-allowed requester gets one reply with CC and fields, then Solved; duplicates do nothing', async () => {
  const t = await setup(msg91Ticket());
  try {
    const runner = t.make();
    await runner.enqueue('42');
    await Promise.all([runner.enqueue('42'), t.make().enqueue('42')]);
    assert.equal(t.zd.state.puts, 1);
    assert.equal(t.taskRuns(), 0);
    const sent = t.zd.state.last;
    assert.equal(sent.comment.public, true);
    assert.equal(sent.comment.body, RULES[0].message);
    assert.equal(sent.status, 'solved');
    assert.equal(sent.type, 'task');
    assert.equal(sent.priority, 'low');
    assert.equal(sent.assignee_id, 11124369388316);
    assert.deepEqual(sent.custom_fields, [{ id: 17537333158300, value: 'msg91' }, { id: 29967378979356, value: 'manav_kumar' }]);
    assert.deepEqual(sent.email_ccs, [{ user_email: 'software.hq@excitel.in', action: 'put' }]);
    assert.ok(sent.tags.includes(COMPLETION_TAG));
    assert.equal(sent.safe_update, true);
    const entry = await t.ledger.get('42');
    assert.equal(entry.state, 'completed');
    assert.equal(entry.task, 'rule:msg91-failed-sms-alert');
  } finally { await t.cleanup(); }
});

test('a ticket from an unknown sender that matches no rule is still refused by the requester lock', async () => {
  const t = await setup(msg91Ticket({ via: { channel: 'email', source: { from: { address: 'someone@example.com' } } } }));
  try {
    await t.make().enqueue('42');
    assert.equal(t.zd.state.puts, 0);
    assert.equal(t.taskRuns(), 0);
    assert.equal((await t.ledger.get('42')).state, 'refused');
  } finally { await t.cleanup(); }
});

test('an MSG91 alert someone already solved is left alone', async () => {
  const t = await setup(msg91Ticket({ status: 'solved' }));
  try {
    await t.make().enqueue('42');
    assert.equal(t.zd.state.puts, 0);
    assert.equal((await t.ledger.get('42')).state, 'refused');
  } finally { await t.cleanup(); }
});

test('a field that does not save is reported as failed and never retried', async () => {
  const t = await setup(msg91Ticket(), { dropPriority: true });
  try {
    await t.make().enqueue('42');
    const entry = await t.ledger.get('42');
    assert.equal(entry.state, 'failed');
    assert.match(entry.error, /solve fields match=false/);
    await t.make().enqueue('42');
    assert.equal(t.zd.state.puts, 1);
  } finally { await t.cleanup(); }
});
