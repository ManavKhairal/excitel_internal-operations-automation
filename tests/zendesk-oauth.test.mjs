import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  getAccessToken, loadZendeskConfig, tokenStore, waitForCallback, zendeskGet,
} from '../src/integrations/zendesk-oauth.mjs';

async function freePort() {
  const s = http.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

// Fake Zendesk: authorize is simulated by the test's openUrl; tokens + tickets are served here.
async function fakeZendesk({ refreshError } = {}) {
  const calls = [];
  let issued = 0;
  let pendingChallenge = null;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const json = body ? JSON.parse(body) : null;
    calls.push({ method: req.method, url: req.url, body: json, auth: req.headers.authorization });
    const send = (status, obj) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
    if (req.method === 'POST' && req.url === '/oauth/tokens') {
      if (json.grant_type === 'authorization_code') {
        const hash = crypto.createHash('sha256').update(json.code_verifier).digest('base64url');
        if (json.code !== 'good-code' || hash !== pendingChallenge || !json.client_secret) return send(400, { error: 'invalid_grant' });
      } else if (json.grant_type === 'refresh_token') {
        if (refreshError) return send(400, { error: refreshError });
      }
      issued += 1;
      return send(200, { access_token: `at-${issued}`, refresh_token: `rt-${issued}`, token_type: 'bearer', scope: 'tickets:read', expires_in: 1800, refresh_token_expires_in: 2592000 });
    }
    if (req.method === 'GET' && req.url === '/api/v2/tickets/42.json') {
      if (!req.headers.authorization?.startsWith('Bearer at-')) return send(401, {});
      return send(200, { ticket: { id: 42, subject: 'Test', status: 'new', requester_id: 7, via: { channel: 'email' } } });
    }
    send(404, {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    calls,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    setChallenge: (c) => { pendingChallenge = c; },
    close: () => new Promise((r) => server.close(r)),
  };
}

async function setup(opts) {
  const zd = await fakeZendesk(opts);
  const port = await freePort();
  const env = {
    ZENDESK_SUBDOMAIN: 'excitel-bss', ZENDESK_CLIENT_ID: 'zd-client', ZENDESK_CLIENT_SECRET: 'shh',
    ZENDESK_REDIRECT_URI: `http://127.0.0.1:${port}/zendesk/oauth/callback`, ZENDESK_SCOPES: 'tickets:read',
  };
  const cfg = loadZendeskConfig(env, { baseUrl: zd.baseUrl });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zd-oauth-'));
  const store = tokenStore(path.join(dir, 'zendesk', 'oauth-token.json'));
  // Simulated browser: user approves, Zendesk redirects back with the given code/state.
  const browser = ({ code = 'good-code', stateOverride, expectScope = 'tickets:read' } = {}) => async (authorizeUrl) => {
    const u = new URL(authorizeUrl);
    assert.equal(u.pathname, '/oauth/authorizations/new');
    assert.equal(u.searchParams.get('scope'), expectScope);
    assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
    zd.setChallenge(u.searchParams.get('code_challenge'));
    const cb = new URL(u.searchParams.get('redirect_uri'));
    cb.searchParams.set('code', code);
    cb.searchParams.set('state', stateOverride ?? u.searchParams.get('state'));
    await fetch(cb).catch(() => {});
  };
  return { zd, cfg, store, browser, cleanup: async () => { await zd.close(); await fs.rm(dir, { recursive: true, force: true }); } };
}

const quiet = () => {};

test('config rejects missing fields and non-loopback redirect URIs', () => {
  assert.throws(() => loadZendeskConfig({}), /ZENDESK_SUBDOMAIN/);
  const base = { ZENDESK_SUBDOMAIN: 'excitel-bss', ZENDESK_CLIENT_ID: 'a', ZENDESK_CLIENT_SECRET: 'b', ZENDESK_SCOPES: 'tickets:read' };
  assert.throws(() => loadZendeskConfig({ ...base, ZENDESK_REDIRECT_URI: 'https://example.com/cb' }), /loopback/);
  assert.throws(() => loadZendeskConfig({ ...base, ZENDESK_REDIRECT_URI: 'http://127.0.0.1/cb' }), /loopback/);
  assert.throws(() => loadZendeskConfig({ ...base, ZENDESK_SUBDOMAIN: 'https://x.zendesk.com', ZENDESK_REDIRECT_URI: 'http://127.0.0.1:1/cb' }), /subdomain/);
});

test('sign-in uses PKCE + state, stores tokens owner-only, and reads one ticket with GET only', async () => {
  const t = await setup();
  try {
    const record = await getAccessToken(t.cfg, t.store, { openUrl: t.browser(), log: quiet });
    assert.equal(record.access_token, 'at-1');
    assert.equal((await fs.stat(t.store.filePath)).mode & 0o777, 0o600);

    const { ticket } = await zendeskGet(t.cfg, record, '/tickets/42.json');
    assert.equal(ticket.id, 42);
    const apiCalls = t.zd.calls.filter((c) => c.url.startsWith('/api/'));
    assert.ok(apiCalls.length > 0 && apiCalls.every((c) => c.method === 'GET'));

    // A second run reuses the saved token without another sign-in.
    const again = await getAccessToken(t.cfg, t.store, { openUrl: () => assert.fail('unexpected sign-in'), log: quiet });
    assert.equal(again.access_token, 'at-1');
  } finally { await t.cleanup(); }
});

test('callback with a wrong state is rejected', async () => {
  const t = await setup();
  try {
    await assert.rejects(getAccessToken(t.cfg, t.store, { openUrl: t.browser({ stateOverride: 'forged' }), log: quiet, callbackTimeoutMs: 5000 }), /state mismatch/);
    assert.equal(await t.store.read(), null);
  } finally { await t.cleanup(); }
});

test('expired access token is refreshed and the rotated refresh token is persisted', async () => {
  const t = await setup();
  try {
    await getAccessToken(t.cfg, t.store, { openUrl: t.browser(), log: quiet });
    const saved = await t.store.read();
    await t.store.write({ ...saved, expires_at: Date.now() - 1 });
    const record = await getAccessToken(t.cfg, t.store, { openUrl: () => assert.fail('unexpected sign-in'), log: quiet });
    assert.equal(record.access_token, 'at-2');
    assert.equal((await t.store.read()).refresh_token, 'rt-2');
    const refresh = t.zd.calls.find((c) => c.body?.grant_type === 'refresh_token');
    assert.equal(refresh.body.refresh_token, 'rt-1');
  } finally { await t.cleanup(); }
});

test('invalid refresh token falls back to a fresh sign-in', async () => {
  const t = await setup({ refreshError: 'invalid_grant' });
  try {
    await getAccessToken(t.cfg, t.store, { openUrl: t.browser(), log: quiet });
    await t.store.write({ ...(await t.store.read()), expires_at: Date.now() - 1 });
    let signedIn = false;
    const record = await getAccessToken(t.cfg, t.store, { openUrl: async (u) => { signedIn = true; await t.browser()(u); }, log: quiet });
    assert.ok(signedIn);
    assert.equal(record.access_token, 'at-2');
  } finally { await t.cleanup(); }
});

test('saved token with different scopes forces a new sign-in', async () => {
  const t = await setup();
  try {
    await getAccessToken(t.cfg, t.store, { openUrl: t.browser(), log: quiet });
    const widened = { ...t.cfg, scopes: ['tickets:read', 'tickets:write'] };
    let signedIn = false;
    await getAccessToken(widened, t.store, {
      openUrl: async (u) => { signedIn = true; await t.browser({ expectScope: 'tickets:read tickets:write' })(u); },
      log: quiet, callbackTimeoutMs: 5000,
    });
    assert.ok(signedIn);
  } finally { await t.cleanup(); }
});

test('callback listener times out cleanly', async () => {
  const port = await freePort();
  const cfg = { redirectUri: `http://127.0.0.1:${port}/cb` };
  await assert.rejects(waitForCallback(cfg, 's', { timeoutMs: 50 }), /Timed out/);
});
