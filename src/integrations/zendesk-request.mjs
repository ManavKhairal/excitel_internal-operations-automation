// Parses a task request from the email body (the ticket's first comment).
// Phase 4 template (only these lines are read; signatures and other text are ignored):
//
//   Task: workforce-access
//   Action: grant            (grant | remove)
//   Tenant: both             (north | south | both)
//   Username: new.agent1     (repeat the line, or separate several with commas)
//
// Free-form emails and sender-specific rules are a later phase.
import { validateWorkforceInput } from '../tasks/workforce-access.mjs';

export class RequestError extends Error {
  constructor(message) { super(message); this.code = 'REQUEST_INVALID'; }
}

export const REQUEST_TEMPLATE = [
  'Task: workforce-access',
  'Action: grant',
  'Tenant: both',
  'Username: new.agent1',
].join('\n');

const KEY = { task: 'task', action: 'action', tenant: 'tenant', username: 'username', usernames: 'username' };
const normalizeTask = (v) => v.trim().toLowerCase().replace(/[\s_]+/g, '-');

export function parseTaskRequest(text, { maxUsers = 20 } = {}) {
  const single = {};
  const usernames = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = line.match(/^\s*(task|action|tenant|usernames?)\s*:\s*(.*?)\s*$/i);
    if (!m) continue;
    const key = KEY[m[1].toLowerCase()];
    const value = m[2];
    if (!value) throw new RequestError(`"${m[1]}:" has no value.`);
    if (key === 'username') { usernames.push(...value.split(/[,;]/).map((u) => u.trim()).filter(Boolean)); continue; }
    if (single[key] !== undefined && single[key].toLowerCase() !== value.toLowerCase()) {
      throw new RequestError(`"${m[1]}:" appears more than once with different values.`);
    }
    single[key] = value;
  }

  if (!single.task) throw new RequestError('No "Task:" line found in the email.');
  const task = normalizeTask(single.task);
  if (task !== 'workforce-access') throw new RequestError(`Task "${single.task}" is not supported yet (supported: workforce-access).`);
  if (!single.action) throw new RequestError('No "Action:" line found (grant or remove).');
  if (!single.tenant) throw new RequestError('No "Tenant:" line found (north, south or both).');
  if (!usernames.length) throw new RequestError('No "Username:" line found.');

  try {
    const valid = validateWorkforceInput({ usernames, tenant: single.tenant, action: single.action, apply: false }, maxUsers);
    return { task, action: valid.action, tenant: single.tenant.trim().toLowerCase(), tenants: valid.tenants, usernames: valid.usernames };
  } catch (err) {
    throw new RequestError(err.message);
  }
}
