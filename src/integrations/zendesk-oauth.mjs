// Zendesk OAuth 2.0 (Authorization Code + PKCE, confidential local client).
// Tokens are never logged. The token file is written owner-only (0600) and
// replaced atomically, because Zendesk rotates refresh tokens on every refresh.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

export class ZendeskError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const REFRESH_MARGIN_MS = 60_000;

export function loadZendeskConfig(env = process.env, overrides = {}) {
  const missing = ['ZENDESK_SUBDOMAIN', 'ZENDESK_CLIENT_ID', 'ZENDESK_CLIENT_SECRET', 'ZENDESK_REDIRECT_URI', 'ZENDESK_SCOPES']
    .filter((k) => !env[k]?.trim());
  if (missing.length) throw new ZendeskError('CONFIG', `Fill these in the local .env: ${missing.join(', ')}`);

  const subdomain = env.ZENDESK_SUBDOMAIN.trim();
  if (!/^[a-z0-9-]+$/i.test(subdomain)) {
    throw new ZendeskError('CONFIG', 'ZENDESK_SUBDOMAIN must be only the subdomain, e.g. "excitel-bss".');
  }

  const redirectUri = env.ZENDESK_REDIRECT_URI.trim();
  let redirect;
  try { redirect = new URL(redirectUri); } catch { throw new ZendeskError('CONFIG', 'ZENDESK_REDIRECT_URI is not a valid absolute URL.'); }
  if (redirect.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(redirect.hostname) || !redirect.port) {
    throw new ZendeskError('CONFIG', 'ZENDESK_REDIRECT_URI must be a loopback URL with an explicit port, e.g. http://127.0.0.1:38917/zendesk/oauth/callback');
  }

  const scopes = env.ZENDESK_SCOPES.trim().split(/\s+/);
  return {
    subdomain,
    clientId: env.ZENDESK_CLIENT_ID.trim(),
    clientSecret: env.ZENDESK_CLIENT_SECRET.trim(),
    redirectUri,
    scopes,
    baseUrl: overrides.baseUrl ?? `https://${subdomain}.zendesk.com`,
  };
}

export function createPkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function buildAuthorizeUrl(cfg, { state, challenge }) {
  const url = new URL('/oauth/authorizations/new', cfg.baseUrl);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    scope: cfg.scopes.join(' '),
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  return url.toString();
}

// Listens on the loopback redirect URI until Zendesk redirects back once.
export function waitForCallback(cfg, expectedState, { timeoutMs = 5 * 60_000, onListening } = {}) {
  const redirect = new URL(cfg.redirectUri);
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, cfg.redirectUri);
      if (url.pathname !== redirect.pathname) { res.writeHead(404).end(); return; }
      const finish = (status, text, outcome) => {
        // Close the connection so a later sign-in never reaches this finished listener via keep-alive.
        res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', Connection: 'close' })
          .end(text, () => server.closeAllConnections());
        clearTimeout(timer);
        server.close();
        outcome();
      };
      const error = url.searchParams.get('error');
      if (url.searchParams.get('state') !== expectedState) {
        return finish(400, 'State mismatch. Close this tab and run the command again.',
          () => reject(new ZendeskError('STATE', 'OAuth state mismatch; sign-in was rejected.')));
      }
      if (error) {
        return finish(400, `Zendesk returned: ${error}. You can close this tab.`,
          () => reject(new ZendeskError('DENIED', `Zendesk authorization failed: ${error} ${url.searchParams.get('error_description') ?? ''}`.trim())));
      }
      const code = url.searchParams.get('code');
      if (!code) {
        return finish(400, 'No authorization code received.', () => reject(new ZendeskError('NO_CODE', 'No authorization code in callback.')));
      }
      finish(200, 'Zendesk sign-in complete. You can close this tab and return to the terminal.', () => resolve(code));
    });
    const timer = setTimeout(() => { server.close(); reject(new ZendeskError('TIMEOUT', 'Timed out waiting for Zendesk sign-in.')); }, timeoutMs);
    server.on('error', (err) => { clearTimeout(timer); reject(new ZendeskError('LISTEN', `Cannot listen on ${cfg.redirectUri}: ${err.message}`)); });
    server.listen(Number(redirect.port), redirect.hostname === 'localhost' ? '127.0.0.1' : redirect.hostname, () => onListening?.());
  });
}

async function tokenRequest(cfg, body) {
  const res = await fetch(new URL('/oauth/tokens', cfg.baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = {}; }
  if (!res.ok || !json.access_token) {
    // Report only the OAuth error fields, never the request or token values.
    const reason = [json.error, json.error_description].filter(Boolean).join(': ') || `HTTP ${res.status}`;
    throw new ZendeskError(json.error === 'invalid_grant' ? 'INVALID_GRANT' : 'TOKEN', `Zendesk token request failed (${reason}).`);
  }
  const now = Date.now();
  return {
    subdomain: cfg.subdomain,
    client_id: cfg.clientId,
    token_type: json.token_type,
    scope: json.scope ?? cfg.scopes.join(' '),
    access_token: json.access_token,
    refresh_token: json.refresh_token ?? null,
    expires_at: json.expires_in ? now + json.expires_in * 1000 : null,
    refresh_expires_at: json.refresh_token_expires_in ? now + json.refresh_token_expires_in * 1000 : null,
    obtained_at: new Date(now).toISOString(),
  };
}

export function exchangeCode(cfg, code, verifier) {
  return tokenRequest(cfg, {
    grant_type: 'authorization_code',
    code,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    redirect_uri: cfg.redirectUri,
    code_verifier: verifier,
    scope: cfg.scopes.join(' '),
  });
}

export function refreshToken(cfg, record) {
  return tokenRequest(cfg, {
    grant_type: 'refresh_token',
    refresh_token: record.refresh_token,
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
  });
}

export function tokenStore(filePath) {
  return {
    filePath,
    async read() {
      try { return JSON.parse(await fs.readFile(filePath, 'utf8')); }
      catch (err) { if (err.code === 'ENOENT') return null; throw err; }
    },
    async write(record) {
      await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
      await fs.rename(tmp, filePath);
    },
  };
}

function scopesMatch(record, cfg) {
  const have = new Set((record.scope ?? '').split(/\s+/).filter(Boolean));
  return cfg.scopes.every((s) => have.has(s));
}

// Returns a valid access token, signing in interactively or refreshing as needed.
export async function getAccessToken(cfg, store, { forceLogin = false, openUrl, log = console.log, callbackTimeoutMs, interactive = true } = {}) {
  let record = forceLogin ? null : await store.read();
  if (record && (record.subdomain !== cfg.subdomain || record.client_id !== cfg.clientId || !scopesMatch(record, cfg))) {
    log('Saved Zendesk sign-in does not match the configured subdomain, client or scopes; signing in again.');
    record = null;
  }

  if (record && record.expires_at && record.expires_at - REFRESH_MARGIN_MS <= Date.now()) {
    if (!record.refresh_token) record = null;
    else {
      try {
        record = await refreshToken(cfg, record);
        await store.write(record); // persist the rotated refresh token before using it
        log('Refreshed the Zendesk access token.');
      } catch (err) {
        if (err.code !== 'INVALID_GRANT') throw err;
        // Another process (e.g. a CLI check) may have rotated the token; use its result if valid.
        const latest = await store.read();
        if (latest?.refresh_token && latest.refresh_token !== record.refresh_token
          && (!latest.expires_at || latest.expires_at - REFRESH_MARGIN_MS > Date.now())) {
          record = latest;
        } else {
          log('Saved Zendesk refresh token is no longer valid; signing in again.');
          record = null;
        }
      }
    }
  }
  if (record) return record;
  if (!interactive) {
    throw new ZendeskError('LOGIN_REQUIRED', 'Zendesk sign-in is required. Run: npm run zendesk:check -- --ticket <ID> --login');
  }

  const state = crypto.randomBytes(16).toString('base64url');
  const { verifier, challenge } = createPkce();
  const authorizeUrl = buildAuthorizeUrl(cfg, { state, challenge });
  const code = await waitForCallback(cfg, state, {
    timeoutMs: callbackTimeoutMs,
    onListening: () => {
      log(`\nSign in to Zendesk (${cfg.subdomain}) and approve access in your browser:\n${authorizeUrl}\n`);
      // Opening the browser is best-effort; the URL above can be opened manually.
      Promise.resolve().then(() => openUrl?.(authorizeUrl)).catch(() => {});
    },
  });
  record = await exchangeCode(cfg, code, verifier);
  await store.write(record);
  log(`Zendesk sign-in saved to ${store.filePath} (owner-only).`);
  return record;
}

export async function zendeskRequest(cfg, record, method, apiPath, body) {
  const res = await fetch(new URL(`/api/v2${apiPath}`, cfg.baseUrl), {
    method,
    headers: {
      Authorization: `Bearer ${record.access_token}`,
      Accept: 'application/json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const where = `${method} ${apiPath}`;
  if (res.ok) return res.status === 204 ? null : res.json();
  // Zendesk validation messages are safe to show; they never contain token values.
  let detail = '';
  try {
    const j = await res.json();
    const items = Object.values(j.details ?? {}).flat();
    detail = items.length
      ? items.map((d) => `\n  - ${d.description ?? d.error}${d.ticket_field_id ? ` (field ${d.ticket_field_id})` : ''}`).join('')
      : (j.description ?? j.error ?? '');
  } catch { /* no body */ }
  const suffix = detail ? ` ${String(detail).slice(0, 2000)}` : '';
  if (res.status === 401) throw new ZendeskError('UNAUTHORIZED', 'Zendesk rejected the access token (401). Run again with --login.');
  if (res.status === 403) throw new ZendeskError('FORBIDDEN', `Zendesk denied ${where} (403): token scope or agent permissions do not allow it.${suffix}`);
  if (res.status === 404) throw new ZendeskError('NOT_FOUND', `${where} returned 404: the ticket does not exist or is not visible to the signed-in agent.`);
  if (res.status === 409) throw new ZendeskError('CONFLICT', `${where} returned 409: the ticket changed after it was read. Nothing was applied; run again.${suffix}`);
  if (res.status === 422) throw new ZendeskError('UNPROCESSABLE', `${where} was rejected by Zendesk (422).${suffix}`);
  throw new ZendeskError('HTTP', `${where} failed with HTTP ${res.status}.${suffix}`);
}

export function zendeskGet(cfg, record, apiPath) {
  return zendeskRequest(cfg, record, 'GET', apiPath);
}

export function hasScope(record, scope) {
  return (record.scope ?? '').split(/\s+/).includes(scope);
}
