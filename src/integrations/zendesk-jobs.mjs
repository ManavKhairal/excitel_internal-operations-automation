// Runs one task per ticket, then the completion step, with a durable per-ticket ledger so
// duplicate or retried webhooks never rerun a task or resend a reply.
//
// Two finish modes, chosen by the task definition:
//   reply_and_solve (e.g. test-echo): public reply + Solved after a verified task.
//   preview         (e.g. workforce-preview): run a preview (never --apply). A clean result
//                   becomes a plain-language public reply + Solved; anything needing
//                   attention becomes an internal note and the ticket stays open.
//
// Ledger states (reply_and_solve):  running -> task_succeeded -> completed
//                                   running -> failed   (no reply; ticket left unsolved)
// Ledger states (preview):          running -> preview_ready -> completed (clean: reply + Solved)
//                                                            -> noted     (needs attention)
// Rules (config/zendesk-rules.json): checked first for every ticket. A matching ticket gets
// the rule's reply + fields + Solved and no task runs: running -> completed | failed | refused.
// Both:                             refused / interrupted   (no task run; needs a person)
// A ticket found in "running" (process crashed mid-task) is marked "interrupted" and is
// NOT rerun automatically, because the task may have partly applied.
import fs from 'node:fs/promises';
import path from 'node:path';
import { zendeskGet } from './zendesk-oauth.mjs';
import { completeTicket, decidePreview, postPreviewNote } from './zendesk-tickets.mjs';
import { matchRule, ruleMatches } from './zendesk-rules.mjs';

export function ledgerStore(filePath) {
  let cache = null;
  const load = async () => {
    if (cache) return cache;
    try { cache = JSON.parse(await fs.readFile(filePath, 'utf8')); } catch (err) { if (err.code !== 'ENOENT') throw err; cache = {}; }
    return cache;
  };
  return {
    filePath,
    async get(id) { return (await load())[id] ?? null; },
    async set(id, entry) {
      const all = await load();
      all[id] = { ...all[id], ...entry, updated_at: new Date().toISOString() };
      await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
      await fs.rename(tmp, filePath);
      return all[id];
    },
    async all() { return { ...(await load()) }; },
  };
}

// The only task wired up so far: a harmless no-op that always verifies, used to test the
// email -> webhook -> reply flow end to end. Real tasks are added in the next phase.
export const TASKS = {
  'test-echo': { finish: 'reply_and_solve', run: async ({ ticket }) => ({ verified: true, summary: `Test task ran for ticket #${ticket.id}.` }) },
};

const asTask = (t) => (typeof t === 'function' ? { finish: 'reply_and_solve', run: t } : t);

export function createJobRunner({ cfg, getRecord, ledger, allowedRequesterId, message, solveFields, ccEmails = [], taskName = 'test-echo', tasks = TASKS, rules = [], log = console.log }) {
  if (!tasks[taskName]) throw new Error(`Unknown task "${taskName}".`);
  const task = asTask(tasks[taskName]);
  let queue = Promise.resolve();

  async function markInterrupted() {
    for (const [id, entry] of Object.entries(await ledger.all())) {
      if (entry.state === 'running') {
        await ledger.set(id, { state: 'interrupted', error: 'Process stopped while the task was running; check manually.' });
        log(`Ticket #${id}: was running when the process stopped; marked interrupted (not rerun).`);
      }
    }
  }

  async function runTicket(ticketId) {
    const prior = await ledger.get(ticketId);
    if (prior && ['completed', 'noted', 'failed', 'refused', 'interrupted', 'running'].includes(prior.state)) {
      log(`Ticket #${ticketId}: already ${prior.state}; ignoring duplicate webhook.`);
      return prior;
    }
    if (rules.length && !['task_succeeded', 'preview_ready'].includes(prior?.state)) {
      const { ticket } = await zendeskGet(cfg, await getRecord(), `/tickets/${ticketId}.json`);
      const rule = matchRule(ticket, rules);
      if (rule) return runRuleTicket(ticketId, rule);
    }
    if (task.finish === 'preview') return runPreviewTicket(ticketId, prior);
    const record = await getRecord();
    const opts = { allowedRequesterId, message, solveFields, ccEmails };

    if (prior?.state !== 'task_succeeded') {
      const preview = await completeTicket(cfg, record, ticketId, { ...opts, apply: false });
      if (preview.action === 'already_done') return ledger.set(ticketId, { state: 'completed', note: preview.reason });
      if (preview.action !== 'complete') {
        log(`Ticket #${ticketId}: refused - ${preview.reason}`);
        return ledger.set(ticketId, { state: 'refused', error: preview.reason });
      }

      await ledger.set(ticketId, { state: 'running', task: taskName, started_at: new Date().toISOString() });
      let result;
      try {
        result = await task.run({ ticket: preview.ticket });
      } catch (err) {
        result = { verified: false, summary: err.message };
      }
      if (!result?.verified) {
        log(`Ticket #${ticketId}: task ${taskName} failed - ${result?.summary ?? 'not verified'}. No reply sent.`);
        return ledger.set(ticketId, { state: 'failed', error: result?.summary ?? 'Task not verified.' });
      }
      await ledger.set(ticketId, { state: 'task_succeeded', summary: result.summary });
      log(`Ticket #${ticketId}: task ${taskName} verified.`);
    } else {
      log(`Ticket #${ticketId}: task already verified earlier; only the reply step remains.`);
    }

    try {
      const done = await completeTicket(cfg, await getRecord(), ticketId, { ...opts, apply: true });
      log(`Ticket #${ticketId}: ${done.reason}${ccEmails.length ? ` CC: ${ccEmails.join(', ')}.` : ''}`);
      if (done.ccWarning) log(`Ticket #${ticketId}: warning - ${done.ccWarning}`);
      return ledger.set(ticketId, { state: 'completed', note: done.reason });
    } catch (err) {
      // Stays task_succeeded: a later webhook or rerun retries only the reply step.
      log(`Ticket #${ticketId}: task verified but reply step failed - ${err.message}`);
      return ledger.set(ticketId, { state: 'task_succeeded', error: err.message });
    }
  }

  async function runRuleTicket(ticketId, rule) {
    await ledger.set(ticketId, { state: 'running', task: `rule:${rule.name}`, started_at: new Date().toISOString() });
    try {
      const done = await completeTicket(cfg, await getRecord(), ticketId, {
        matches: (ticket) => ruleMatches(rule, ticket), message: rule.message, solveFields: rule.solveFields, ccEmails: rule.ccEmails, apply: true,
      });
      if (done.action === 'refuse') {
        log(`Ticket #${ticketId}: rule ${rule.name} refused - ${done.reason}`);
        return ledger.set(ticketId, { state: 'refused', error: done.reason });
      }
      log(`Ticket #${ticketId}: rule ${rule.name} - ${done.reason}${rule.ccEmails.length ? ` CC: ${rule.ccEmails.join(', ')}.` : ''}`);
      if (done.ccWarning) log(`Ticket #${ticketId}: warning - ${done.ccWarning}`);
      return ledger.set(ticketId, { state: 'completed', note: done.reason });
    } catch (err) {
      // Not retried automatically; the completion tag already blocks a duplicate reply.
      log(`Ticket #${ticketId}: rule ${rule.name} failed - ${err.message}. Ticket left for a person.`);
      return ledger.set(ticketId, { state: 'failed', error: err.message });
    }
  }

  async function runPreviewTicket(ticketId, prior) {
    if (prior?.state !== 'preview_ready') {
      const { ticket } = await zendeskGet(cfg, await getRecord(), `/tickets/${ticketId}.json`);
      const decision = decidePreview(ticket, ticketId, allowedRequesterId);
      if (decision.action === 'already_done') return ledger.set(ticketId, { state: 'noted', note: decision.reason });
      if (decision.action !== 'preview') {
        log(`Ticket #${ticketId}: refused - ${decision.reason}`);
        return ledger.set(ticketId, { state: 'refused', error: decision.reason });
      }
      await ledger.set(ticketId, { state: 'running', task: taskName, started_at: new Date().toISOString() });
      let result;
      try {
        result = await task.run({ ticket });
      } catch (err) {
        result = { ok: false, status: 'ERROR', summary: err.message, message: `The automatic check could not run, so nothing was done. The ticket has been left open.\n\nProblem: ${err.message}` };
      }
      await ledger.set(ticketId, {
        state: 'preview_ready', ok: result.ok, status: result.status, summary: result.summary, message_body: result.message, report_dir: result.reportDir ?? null,
      });
      log(`Ticket #${ticketId}: ${taskName} finished - ${result.status}${result.ok ? '' : ' (needs review)'}.`);
      prior = await ledger.get(ticketId);
    } else {
      log(`Ticket #${ticketId}: preview already finished; only the Zendesk update remains.`);
    }

    try {
      if (prior.ok) {
        const done = await completeTicket(cfg, await getRecord(), ticketId, { allowedRequesterId, message: prior.message_body, solveFields, ccEmails, apply: true });
        if (done.action === 'refuse') throw new Error(done.reason);
        log(`Ticket #${ticketId}: ${done.action === 'already_done' ? done.reason : `Preview result sent as a reply; ticket marked Solved.${ccEmails.length ? ` CC: ${ccEmails.join(', ')}.` : ''}`}`);
        if (done.ccWarning) log(`Ticket #${ticketId}: warning - ${done.ccWarning}`);
        return ledger.set(ticketId, { state: 'completed', note: done.reason });
      }
      const done = await postPreviewNote(cfg, await getRecord(), ticketId, { allowedRequesterId, body: prior.message_body });
      if (done.action === 'refuse') throw new Error(done.reason);
      log(`Ticket #${ticketId}: needs attention - internal note posted; ticket left open.`);
      return ledger.set(ticketId, { state: 'noted', note: done.reason });
    } catch (err) {
      // Stays preview_ready: a later webhook retries only the Zendesk update, never the preview.
      log(`Ticket #${ticketId}: preview finished but the Zendesk update failed - ${err.message}`);
      return ledger.set(ticketId, { state: 'preview_ready', error: err.message });
    }
  }

  return {
    markInterrupted,
    // Serialized: one ticket at a time, so tokens and the ledger are never raced.
    enqueue(ticketId) {
      const job = queue.then(() => runTicket(ticketId)).catch((err) => {
        log(`Ticket #${ticketId}: error - ${err.message}`);
      });
      queue = job;
      return job;
    },
  };
}
