#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { runTask } from './task-runner.mjs';

export async function main(argv = process.argv.slice(2)) {
  const { values: args } = parseArgs({ args: argv, options: {
    'erp-code': { type: 'string' }, partner: { type: 'string' }, apply: { type: 'boolean', default: false },
    'login-only': { type: 'boolean', default: false }, help: { type: 'boolean', default: false }
  }, strict: true });
  if (args.help) {
    console.log(`Procare API -> CoreHR employee deactivation (staging)\n
npm run login
npm start -- --erp-code 40057
npm start -- --erp-code 40057 --apply
npm start -- --task erp-deactivation --erp-code 40057 --partner "Partner 4"

npm start -- --task deposit-refundability --help
npm start -- --task workforce-access --help
npm start -- --task procare-subscriber-synchronization --help

Default is DRY RUN. The partner and its employees come from the Procare
partner-details API (PROCARE_API_TOKEN in .env); no Procare browser login.
--erp-code CODE      Required: the partner's numeric ERP Code (identity_id).
--partner "NAME"     Optional: stops unless the API's partner name matches exactly.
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
