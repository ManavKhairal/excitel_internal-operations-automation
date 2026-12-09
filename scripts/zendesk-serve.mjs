// Phase 3: webhook receiver. Zendesk trigger -> (Cloudflare tunnel) -> this server -> task -> reply.
// Usage: npm run zendesk:serve
// Listens on 127.0.0.1 only; expose it with: cloudflared tunnel --url http://127.0.0.1:<port>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAccessToken, hasScope, loadZendeskConfig, tokenStore } from '../src/integrations/zendesk-oauth.mjs';
import { createJobRunner, ledgerStore, TASKS } from '../src/integrations/zendesk-jobs.mjs';
import { createWorkforcePreviewTask } from '../src/integrations/zendesk-task-runner.mjs';
import { parseCcList, parseSolveFields, TEST_COMPLETION_MESSAGE } from '../src/integrations/zendesk-tickets.mjs';
import { createWebhookServer } from '../src/integrations/zendesk-webhook.mjs';
import { loadRules } from '../src/integrations/zendesk-rules.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(root, '.env');
if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
const WEBHOOK_PATH = '/zendesk/webhook';
const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);

try {
  const cfg = loadZendeskConfig();
  const secret = process.env.ZENDESK_WEBHOOK_SECRET?.trim();
  if (!secret) throw new Error('Fill ZENDESK_WEBHOOK_SECRET in the local .env (Zendesk webhook > Reveal secret).');
  const port = Number(process.env.ZENDESK_WEBHOOK_PORT || 38918);
  const allowedRequesterId = process.env.ZENDESK_ALLOWED_REQUESTER_ID?.trim();
  if (!allowedRequesterId) throw new Error('ZENDESK_ALLOWED_REQUESTER_ID is empty; refusing to start.');
  const solveFields = parseSolveFields({ type: process.env.ZENDESK_SOLVE_TYPE, custom: process.env.ZENDESK_SOLVE_FIELDS });
  const ccEmails = parseCcList(process.env.ZENDESK_REPLY_CC, process.env.ZENDESK_REPLY_CC_DOMAINS);
  const workforceConfig = JSON.parse(fs.readFileSync(path.join(root, 'config', 'workforce-access.json'), 'utf8'));
  const tasks = { ...TASKS, 'workforce-preview': createWorkforcePreviewTask(root, { maxUsers: workforceConfig.maxUsers }) };
  const taskName = process.env.ZENDESK_AUTOMATION_TASK?.trim() || 'test-echo';
  const rules = await loadRules(path.join(root, 'config', 'zendesk-rules.json'));
  if (!tasks[taskName]) throw new Error(`ZENDESK_AUTOMATION_TASK must be one of: ${Object.keys(tasks).join(', ')}.`);

  const store = tokenStore(path.join(root, '.state', 'zendesk', 'oauth-token.json'));
  const getRecord = () => getAccessToken(cfg, store, { interactive: false, log });
  const record = await getRecord(); // fail fast if sign-in is missing
  if (!hasScope(record, 'tickets:write')) throw new Error('Saved token lacks tickets:write; run npm run zendesk:complete -- --ticket <ID> --login');

  const ledger = ledgerStore(path.join(root, '.state', 'zendesk', 'jobs.json'));
  const runner = createJobRunner({ cfg, getRecord, ledger, allowedRequesterId, message: TEST_COMPLETION_MESSAGE, solveFields, ccEmails, taskName, tasks, rules, log });
  await runner.markInterrupted();

  const server = createWebhookServer({ secret, path: WEBHOOK_PATH, onTicket: (id) => runner.enqueue(id), log });
  server.listen(port, '127.0.0.1', () => {
    log(`Listening on http://127.0.0.1:${port}${WEBHOOK_PATH} (task: ${taskName}${tasks[taskName].finish === 'preview' ? ' - preview only: clean = reply + Solved, otherwise internal note' : ''}, requester lock: ${allowedRequesterId}, reply CC: ${ccEmails.join(', ') || 'none'}).`);
    for (const rule of rules) log(`Rule ${rule.name}: ${rule.match.from} + subject "${rule.match.subject}" -> reply + Solved (CC: ${rule.ccEmails.join(', ') || 'none'}).`);
    log(`Expose it with: cloudflared tunnel --url http://127.0.0.1:${port}`);
  });
  const stop = () => { log('Stopping.'); server.close(() => process.exit(0)); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
} catch (err) {
  console.error(`Zendesk webhook server failed to start: ${err.message}`);
  process.exitCode = 1;
}
