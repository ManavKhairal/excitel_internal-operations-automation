// Phase 2: post one public completion reply and mark the ticket Solved.
// Usage: npm run zendesk:complete -- --ticket <ID> [--apply] [--login]
// Preview (read-only) by default. --apply sends the reply + Solved, then verifies.
// Only tickets whose requester is ZENDESK_ALLOWED_REQUESTER_ID can be changed.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { getAccessToken, hasScope, loadZendeskConfig, tokenStore } from '../src/integrations/zendesk-oauth.mjs';
import { completeTicket, parseCcList, parseSolveFields, TEST_COMPLETION_MESSAGE } from '../src/integrations/zendesk-tickets.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(root, '.env');
if (fs.existsSync(envPath)) process.loadEnvFile(envPath);

const DEFAULT_MESSAGE = TEST_COMPLETION_MESSAGE;

function openInBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  try { spawn(cmd, [url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref(); } catch { /* URL is printed anyway */ }
}

try {
  const { values } = parseArgs({ options: {
    ticket: { type: 'string' }, apply: { type: 'boolean', default: false }, login: { type: 'boolean', default: false },
  } });
  if (!/^\d+$/.test(values.ticket ?? '')) throw new Error('Pass one numeric ticket ID: npm run zendesk:complete -- --ticket 12345');

  const cfg = loadZendeskConfig();
  for (const s of ['tickets:read', 'tickets:write']) {
    if (!cfg.scopes.includes(s)) throw new Error(`ZENDESK_SCOPES must include ${s} (currently "${cfg.scopes.join(' ')}").`);
  }
  const allowedRequesterId = process.env.ZENDESK_ALLOWED_REQUESTER_ID?.trim();
  const solveFields = parseSolveFields({ type: process.env.ZENDESK_SOLVE_TYPE, custom: process.env.ZENDESK_SOLVE_FIELDS });
  const ccEmails = parseCcList(process.env.ZENDESK_REPLY_CC, process.env.ZENDESK_REPLY_CC_DOMAINS);

  const store = tokenStore(path.join(root, '.state', 'zendesk', 'oauth-token.json'));
  const record = await getAccessToken(cfg, store, { forceLogin: values.login, openUrl: openInBrowser });
  if (!hasScope(record, 'tickets:write')) throw new Error(`Zendesk granted "${record.scope}" without tickets:write. Add it to the client's Allowed scopes and run with --login.`);

  const result = await completeTicket(cfg, record, values.ticket, { allowedRequesterId, message: DEFAULT_MESSAGE, apply: values.apply, solveFields, ccEmails });
  const t = result.ticket;
  console.log(`\nTicket #${t.id} "${t.subject}" | status: ${t.status} | requester: ${t.requester_id}`);
  console.log(`Decision: ${result.action} - ${result.reason}`);
  if (result.action === 'complete' && !values.apply) {
    console.log('\nPreview only. With --apply this would post this public reply and set status to Solved:\n');
    console.log(DEFAULT_MESSAGE.replace(/^/gm, '  | '));
    console.log(`\nIt would also set: type=${solveFields.type ?? '(unchanged)'}${solveFields.customFields.map((f) => `, field ${f.id}=${f.value}`).join('')}`);
    console.log(`CC on the reply: ${ccEmails.join(', ') || 'none'}`);
    console.log('\nNo ticket was changed and no reply was sent.');
  } else if (!result.applied) {
    console.log('No ticket was changed and no reply was sent.');
  }
  if (result.applied) console.log(`${result.reason}${ccEmails.length ? ` CC: ${ccEmails.join(', ')}.` : ''}`);
  if (result.ccWarning) console.log(`Warning: ${result.ccWarning}`);
  if (result.action === 'refuse') process.exitCode = 2;
} catch (err) {
  console.error(`Zendesk completion failed: ${err.message}`);
  process.exitCode = 1;
}
