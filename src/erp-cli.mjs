#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runTask } from './task-runner.mjs';

export async function main(argv = process.argv.slice(2)) {
  const { values: args } = parseArgs({ args: argv, options: {
    'erp-code': { type: 'string' }, partner: { type: 'string' }, apply: { type: 'boolean', default: false },
    environment: { type: 'string', default: 'staging' }, tenant: { type: 'string' },
    'login-only': { type: 'boolean', default: false }, help: { type: 'boolean', default: false }
  }, strict: true });
  if (args.help) {
    console.log(`Procare API -> CoreHR employee deactivation (staging by default, production on request)\n
npm run login
npm start -- --erp-code 40057
npm start -- --erp-code 40057 --apply
npm start -- --task erp-deactivation --erp-code 40057 --partner "Partner 4"

Production (CoreHR URL in config/production.json, credentials in .env). The API
tenant is north or south; CoreHR has one tenant:
npm run login -- --environment production --tenant north
npm start -- --environment production --tenant north --erp-code 12345
npm start -- --environment production --tenant south --erp-code 12345 --apply

npm start -- --task deposit-refundability --help
npm start -- --task workforce-access --help
npm start -- --task procare-subscriber-synchronization --help

Default is DRY RUN. The partner and its employees come from the Procare
partner-details API (PROCARE_API_TOKEN in .env); no Procare browser login.
--erp-code CODE      Required: the partner's numeric ERP Code (identity_id).
--partner "NAME"     Optional: stops unless the API's partner name matches exactly.
--environment staging|production  Default staging. Production changes real CoreHR employees.
--tenant north|south Required for production: which Procare tenant holds the partner.
--apply              Save status changes without an extra confirmation prompt.
Only Inactive or Terminated partners are processed. Only employees whose Procare
status is Active are sent to CoreHR; Inactive and Deleted employees are skipped.

No Gmail, Zendesk, Joget, or automatic retry of Save is included.`);
    return;
  }
  const terminal = process.stdin.isTTY ? createInterface({ input: process.stdin, output: process.stdout }) : null;
  try {
    const { 'erp-code': erpCode, ...rest } = args;
    const result = await runTask('erp-deactivation', { ...rest, ...(erpCode !== undefined ? { erpCode } : {}) }, {
      ask: terminal ? prompt => terminal.question(prompt) : undefined
    });
    if (result.exitCode) process.exitCode = result.exitCode;
  } finally { terminal?.close(); }
}

// Preserve direct invocation in addition to the central task-selection CLI.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch (error) { console.error(`STOPPED: ${error.code || error.name}: ${error.message.split('\n')[0]}`); process.exitCode = 1; }
}
