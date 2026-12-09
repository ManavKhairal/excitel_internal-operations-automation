import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createJobRunner, ledgerStore } from '../src/integrations/zendesk-jobs.mjs';
import { parseTaskRequest } from '../src/integrations/zendesk-request.mjs';
import {
  createWorkforcePreviewTask, readTaskReport, runTaskCli, runWorkforcePreview, workforcePreviewArgs,
} from '../src/integrations/zendesk-task-runner.mjs';
import { COMPLETION_TAG, PREVIEW_TAG } from '../src/integrations/zendesk-tickets.mjs';

const EMAIL = `Hi team,

Task: workforce-access
Action: Grant
Tenant: Both
Username: new.agent1, new.agent2
Username: new.agent3

Thanks,
Manav Kumar
Business Software Support
Phone: 12345
To unsubscribe from this group, send an email to someone@example.com.`;

test('email template is parsed; signature and other text are ignored', () => {
  assert.deepEqual(parseTaskRequest(EMAIL), {
    task: 'workforce-access', action: 'grant', tenant: 'both', tenants: ['north', 'south'], usernames: ['new.agent1', 'new.agent2', 'new.agent3'],
  });
  assert.equal(parseTaskRequest('task: Workforce Access\naction: remove\ntenant: hyd\nusernames: a.b').tenants[0], 'south');
});

test('malformed requests are rejected with a clear reason', () => {
  const base = 'Task: workforce-access\nAction: grant\nTenant: north\nUsername: a.b';
  assert.throws(() => parseTaskRequest('Hello, please help'), /No "Task:" line/);
  assert.throws(() => parseTaskRequest(base.replace('workforce-access', 'erp-deactivation')), /not supported yet/);
  assert.throws(() => parseTaskRequest(base.replace('Action: grant\n', '')), /No "Action:"/);
  assert.throws(() => parseTaskRequest(base.replace('Tenant: north\n', '')), /No "Tenant:"/);
  assert.throws(() => parseTaskRequest(base.replace('Username: a.b', '')), /No "Username:"/);
  assert.throws(() => parseTaskRequest(base.replace('north', 'east')), /tenant/i);
  assert.throws(() => parseTaskRequest(base.replace('grant', 'delete')), /grant or remove/);
  assert.throws(() => parseTaskRequest(`${base}\nAction: remove`), /more than once/);
  assert.throws(() => parseTaskRequest(base.replace('a.b', 'bad"name')), /Unexpected username/);
  assert.throws(() => parseTaskRequest(base, { maxUsers: 0 }), /usernames/);
});

test('preview command never includes --apply', async () => {
  const req = parseTaskRequest(EMAIL);
  const args = workforcePreviewArgs(req);
  assert.deepEqual(args, ['--task', 'workforce-access', '--username', 'new.agent1', '--username', 'new.agent2', '--username', 'new.agent3', '--tenant', 'both', '--action', 'grant']);
  assert.ok(!args.includes('--apply'));
  await assert.rejects(runTaskCli('/nonexistent', [...args, '--apply']), /Refusing to run with --apply/);
});

// Temporary project root with a stand-in src/cli.mjs that records its args and writes a report.
async function fakeRoot(behaviour) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'zd-preview-'));
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src', 'cli.mjs'), `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
fs.writeFileSync(path.join(${JSON.stringify(root)}, 'args.json'), JSON.stringify(args));
const b = ${JSON.stringify(behaviour)};
if (b.crash) { console.error('STOPPED: LOGIN: could not sign in'); process.exit(1); }
const dir = path.join(${JSON.stringify(root)}, 'output', 'run1');
fs.mkdirSync(dir, { recursive: true });
const results = b.outcomes.map(([username, tenant, outcome]) => ({ username, tenant, outcome, message: 'msg' }));
fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ mode: 'dry-run', status: b.status, results, cleanup: { logout: 'LOGGED_OUT', browser: 'CLOSED' } }));
console.log('Logout: LOGGED_OUT; reports: ' + dir);
process.exit(b.exit);
`);
  return root;
}

test('clean preview is ok; exceptions or crashes are flagged for review', async () => {
  const req = parseTaskRequest('Task: workforce-access\nAction: grant\nTenant: north\nUsername: a.b');

  const okRoot = await fakeRoot({ status: 'PREVIEW_COMPLETED', exit: 0, outcomes: [['a.b', 'north', 'WOULD_GRANT_ACCESS']] });
  const ok = await runWorkforcePreview(okRoot, req);
  assert.equal(ok.ok, true);
  assert.equal(ok.reportDir, path.join('output', 'run1'));
  assert.match(ok.message, /^Hello,/);
  assert.match(ok.message, /This was a check only: no changes have been made/);
  assert.match(ok.message, /Request: Give Sales group access in Workforce/);
  assert.match(ok.message, /Region: North \(Delhi\)/);
  assert.match(ok.message, /• a\.b, North \(Delhi\): Ready to give access\./);
  // Nothing technical in what people read.
  for (const s of ['npm', '--apply', 'output', 'WOULD_', 'PREVIEW_COMPLETED', 'dry-run', 'Logout']) assert.ok(!ok.message.includes(s), s);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(okRoot, 'args.json'), 'utf8')), workforcePreviewArgs(req));

  const exRoot = await fakeRoot({ status: 'COMPLETED_WITH_EXCEPTIONS', exit: 2, outcomes: [['a.b', 'north', 'USER_NOT_FOUND']] });
  const ex = await runWorkforcePreview(exRoot, req);
  assert.equal(ex.ok, false);
  assert.match(ex.message, /needs attention.*left open/);
  assert.match(ex.message, /• a\.b, North \(Delhi\): User not found in this region\./);
  assert.match(ex.message, /Problem: One or more users were not found/);
  for (const s of ['npm', '--apply', 'USER_NOT_FOUND', 'COMPLETED_WITH_EXCEPTIONS']) assert.ok(!ex.message.includes(s), s);

  const crashRoot = await fakeRoot({ crash: true });
  const crash = await runWorkforcePreview(crashRoot, req);
  assert.equal(crash.ok, false);
  assert.match(crash.message, /Problem: The check could not start or did not finish/);

  for (const r of [okRoot, exRoot, crashRoot]) await fs.rm(r, { recursive: true, force: true });
});

test('report paths outside the project output folder are ignored', async () => {
  assert.deepEqual(await readTaskReport('/proj', 'reports: /etc'), { reportDir: null, report: null });
  assert.deepEqual(await readTaskReport('/proj', 'nothing here'), { reportDir: null, report: null });
});

// Simulated Zendesk for the internal-note flow.
async function fakeZendesk({ requester = 111, description = EMAIL, failPuts = 0 } = {}) {
  const state = { ticket: { id: 42, status: 'new', requester_id: requester, tags: [], updated_at: 't0', description }, comments: [], puts: 0 };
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
      state.last = u;
      state.comments.push({ public: u.comment.public, plain_body: u.comment.body });
      state.ticket = { ...state.ticket, ...(u.status ? { status: u.status } : {}), ...(u.type ? { type: u.type } : {}), tags: u.tags, updated_at: `t${state.puts}`, email_cc_ids: [] };
      return send(200, { ticket: state.ticket });
    }
    send(404, {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { state, cfg: { baseUrl: `http://127.0.0.1:${server.address().port}` }, close: () => new Promise((r) => server.close(r)) };
}

async function setup(zdOpts, runPreview) {
  const zd = await fakeZendesk(zdOpts);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zd-preview-jobs-'));
  const ledger = ledgerStore(path.join(dir, 'jobs.json'));
  let runs = 0;
  const task = createWorkforcePreviewTask('/proj', { runPreview: async (root, request) => { runs += 1; return runPreview(request); } });
  const make = () => createJobRunner({
    cfg: zd.cfg, getRecord: async () => ({ access_token: 'at', scope: 'tickets:read tickets:write' }), ledger,
    allowedRequesterId: '111', message: 'unused', solveFields: { type: 'question', customFields: [] },
    taskName: 'workforce-preview', tasks: { 'workforce-preview': task }, log: () => {},
  });
  return { zd, ledger, make, runs: () => runs, cleanup: async () => { await zd.close(); await fs.rm(dir, { recursive: true, force: true }); } };
}

const okPreview = (request) => ({ ok: true, status: 'PREVIEW_COMPLETED', summary: 's', message: `Hello,\n\nChecked: ${request.usernames.join(', ')}` });
const attentionPreview = () => ({ ok: false, status: 'COMPLETED_WITH_EXCEPTIONS', summary: 's', message: 'The automatic check needs attention.\n\nProblem: user not found' });

test('clean preview: one public reply + Solved with required fields; duplicates never rerun', async () => {
  const t = await setup({}, okPreview);
  try {
    const runner = t.make();
    await runner.enqueue('42');
    assert.equal((await t.ledger.get('42')).state, 'completed'); // verified on the first pass
    await Promise.all([runner.enqueue('42'), runner.enqueue('42')]);
    assert.equal(t.runs(), 1);
    assert.equal(t.zd.state.puts, 1);
    assert.equal(t.zd.state.last.comment.public, true);
    assert.equal(t.zd.state.last.status, 'solved');
    assert.equal(t.zd.state.last.type, 'question');
    assert.ok(t.zd.state.ticket.tags.includes(COMPLETION_TAG));
    assert.match(t.zd.state.comments[0].plain_body, /Checked: new\.agent1, new\.agent2, new\.agent3/);
    assert.equal((await t.ledger.get('42')).state, 'completed');
    await t.make().enqueue('42');
    assert.equal(t.runs(), 1);
    assert.equal(t.zd.state.puts, 1);
  } finally { await t.cleanup(); }
});

test('preview needing attention: internal note only, ticket left open', async () => {
  const t = await setup({}, attentionPreview);
  try {
    await t.make().enqueue('42');
    assert.equal(t.zd.state.puts, 1);
    assert.equal(t.zd.state.last.comment.public, false);
    assert.equal(t.zd.state.last.status, undefined);
    assert.equal(t.zd.state.ticket.status, 'new');
    assert.ok(t.zd.state.ticket.tags.includes(PREVIEW_TAG));
    assert.equal((await t.ledger.get('42')).state, 'noted');
  } finally { await t.cleanup(); }
});

test('malformed email: no task runs; an internal note explains the expected format', async () => {
  const t = await setup({ description: 'Please give access to new.agent1' }, okPreview);
  try {
    await t.make().enqueue('42');
    assert.equal(t.runs(), 0);
    assert.equal(t.zd.state.last.comment.public, false);
    assert.match(t.zd.state.comments[0].plain_body, /could not understand this request[\s\S]*Reason: No "Task:" line[\s\S]*Task: workforce-access/);
    assert.equal(t.zd.state.ticket.status, 'new');
    assert.equal((await t.ledger.get('42')).status, 'REQUEST_INVALID');
  } finally { await t.cleanup(); }
});

test('other requester: no task, no note', async () => {
  const t = await setup({ requester: 999 }, okPreview);
  try {
    await t.make().enqueue('42');
    assert.equal(t.runs(), 0);
    assert.equal(t.zd.state.puts, 0);
    assert.equal((await t.ledger.get('42')).state, 'refused');
  } finally { await t.cleanup(); }
});

test('Zendesk update failure keeps the finished preview; a retry sends only the update', async () => {
  const t = await setup({ failPuts: 1 }, okPreview);
  try {
    await t.make().enqueue('42');
    assert.equal((await t.ledger.get('42')).state, 'preview_ready');
    await t.make().enqueue('42');
    assert.equal(t.runs(), 1);
    assert.equal((await t.ledger.get('42')).state, 'completed');
    assert.equal(t.zd.state.comments.length, 1);
  } finally { await t.cleanup(); }
});
