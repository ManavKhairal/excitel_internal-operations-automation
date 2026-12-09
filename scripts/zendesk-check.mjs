// Phase 1: read-only Zendesk OAuth check for one ticket.
// Usage: npm run zendesk:check -- --ticket <ID> [--login]
// Sends GET requests to the Ticketing API only; never replies or changes tickets.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { getAccessToken, loadZendeskConfig, tokenStore, zendeskGet } from '../src/integrations/zendesk-oauth.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(root, '.env');
if (fs.existsSync(envPath)) process.loadEnvFile(envPath);

function openInBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  try { spawn(cmd, [url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref(); } catch { /* URL is printed anyway */ }
}

try {
  const { values } = parseArgs({ options: { ticket: { type: 'string' }, login: { type: 'boolean', default: false } } });
  if (!/^\d+$/.test(values.ticket ?? '')) throw new Error('Pass one numeric test ticket ID: npm run zendesk:check -- --ticket 12345');

  const cfg = loadZendeskConfig();
  if (!cfg.scopes.includes('tickets:read')) {
    throw new Error(`ZENDESK_SCOPES must include tickets:read (currently "${cfg.scopes.join(' ')}").`);
  }

  const store = tokenStore(path.join(root, '.state', 'zendesk', 'oauth-token.json'));
  const record = await getAccessToken(cfg, store, { forceLogin: values.login, openUrl: openInBrowser });

  const { ticket } = await zendeskGet(cfg, record, `/tickets/${values.ticket}.json`);
  if (String(ticket?.id) !== values.ticket) throw new Error(`Zendesk returned ticket ${ticket?.id}, expected ${values.ticket}.`);

  console.log(`\nOAuth read check passed for ${cfg.subdomain}.zendesk.com (granted scope: ${record.scope}).`);
  console.log(`  Ticket:       #${ticket.id}`);
  console.log(`  Subject:      ${ticket.subject}`);
  console.log(`  Status:       ${ticket.status}`);
  console.log(`  Channel:      ${ticket.via?.channel ?? 'unknown'}`);
  console.log(`  Requester ID: ${ticket.requester_id}`);
  console.log(`  Created:      ${ticket.created_at}`);
  console.log('No ticket was changed and no reply was sent.');
} catch (err) {
  console.error(`Zendesk check failed: ${err.message}`);
  process.exitCode = 1;
}
