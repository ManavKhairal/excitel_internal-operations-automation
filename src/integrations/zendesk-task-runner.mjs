// Runs an existing task CLI as a child process for a Zendesk request, preview only.
// The verdict comes from the task's own report.json, never from console text alone.
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseTaskRequest, RequestError, REQUEST_TEMPLATE } from './zendesk-request.mjs';

const DEFAULT_TIMEOUT_MS = 15 * 60_000;
const MAX_CAPTURE = 64_000;

export function workforcePreviewArgs(request) {
  const args = ['--task', 'workforce-access'];
  for (const u of request.usernames) args.push('--username', u);
  args.push('--tenant', request.tenant, '--action', request.action);
  if (args.includes('--apply')) throw new Error('Refusing to build an --apply command in preview mode.');
  return args;
}

// Spawns `node src/cli.mjs <args>` in the project root and resolves with exit code, output and report.
export function runTaskCli(root, args, { timeoutMs = DEFAULT_TIMEOUT_MS, spawnImpl = spawn, env = process.env } = {}) {
  if (args.includes('--apply')) return Promise.reject(new Error('Refusing to run with --apply from Zendesk (preview-only mode).'));
  return new Promise((resolve) => {
    const child = spawnImpl(process.execPath, [path.join(root, 'src', 'cli.mjs'), ...args], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d) => { if (stdout.length < MAX_CAPTURE) stdout += d; });
    child.stderr.on('data', (d) => { if (stderr.length < MAX_CAPTURE) stderr += d; });
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); resolve({ exitCode: null, stdout, stderr: `${stderr}${err.message}`, timedOut }); });
    child.on('close', (exitCode) => { clearTimeout(timer); resolve({ exitCode, stdout, stderr, timedOut }); });
  });
}

export async function readTaskReport(root, stdout) {
  const m = [...String(stdout).matchAll(/reports?:\s*(\S.*?)\s*$/gim)].pop();
  if (!m) return { reportDir: null, report: null };
  const reportDir = path.resolve(root, m[1].trim());
  // Only trust reports inside this project's output folder.
  if (!reportDir.startsWith(path.join(root, 'output') + path.sep)) return { reportDir: null, report: null };
  try {
    return { reportDir, report: JSON.parse(await fs.readFile(path.join(reportDir, 'report.json'), 'utf8')) };
  } catch {
    return { reportDir, report: null };
  }
}

// ---- Plain-language wording (for requesters and non-technical agents) ----------------------

const REGION = { north: 'North (Delhi)', south: 'South (Hyderabad)' };
const regionList = (tenants) => tenants.map((t) => REGION[t] ?? t).join(' and ');

const OUTCOME_TEXT = {
  WOULD_GRANT_ACCESS: 'Ready to give access.',
  WOULD_REMOVE_ACCESS: 'Ready to remove access.',
  ALREADY_MEMBER: 'Already has access. Nothing needs to change.',
  ALREADY_NOT_MEMBER: 'Already has no access. Nothing needs to change.',
  USER_NOT_FOUND: 'User not found in this region.',
  NOT_PROCESSED: 'Not checked.',
};
const outcomeText = (r) => OUTCOME_TEXT[r.outcome] ?? `Could not be checked${r.message ? `: ${r.message}` : '.'}`;

export function describeRequest(request) {
  return [
    `Request: ${request.action === 'grant' ? 'Give' : 'Remove'} Sales group access in Workforce`,
    `Region: ${regionList(request.tenants)}`,
    `User${request.usernames.length > 1 ? 's' : ''}: ${request.usernames.join(', ')}`,
  ];
}

function resultLines(report) {
  return (report?.results ?? []).map((r) => `• ${r.username}, ${REGION[r.tenant] ?? r.tenant}: ${outcomeText(r)}`);
}

// Public reply for a clean preview (the ticket is then marked Solved).
export function previewReplyText(request, report) {
  return [
    'Hello,',
    '',
    'We have checked your Workforce access request. This was a check only: no changes have been made.',
    '',
    ...describeRequest(request),
    '',
    'Results:',
    ...resultLines(report),
    '',
    'This ticket has been marked as solved. Reply to this email if anything needs to change.',
  ].join('\n');
}

// Internal note when the check needs attention (the ticket stays open).
export function previewAttentionText(request, report, problem) {
  return [
    'The automatic check needs attention. No changes were made and the ticket has been left open.',
    '',
    ...describeRequest(request),
    '',
    ...(report?.results?.length ? ['Results:', ...resultLines(report), ''] : []),
    ...(problem ? [`Problem: ${problem}`] : []),
  ].join('\n').trim();
}

// Runs the Workforce preview. ok=true only for a clean preview; message is plain language.
// Technical details (report folder, status) are returned separately for logs and the ledger.
export async function runWorkforcePreview(root, request, opts = {}) {
  const run = await runTaskCli(root, workforcePreviewArgs(request), opts);
  const { reportDir, report } = await readTaskReport(root, run.stdout);
  const ok = run.exitCode === 0 && report?.mode === 'dry-run' && report?.status === 'PREVIEW_COMPLETED';
  const status = run.timedOut ? 'TIMED_OUT' : report?.status ?? `EXIT_${run.exitCode}`;

  let problem = null;
  if (!ok) {
    if (run.timedOut) problem = 'The check took too long and was stopped.';
    else if (report?.error) problem = report.error.message;
    else if (!report) problem = 'The check could not start or did not finish (for example, the Workforce sign-in failed).';
    else if ((report.results ?? []).some((r) => r.outcome === 'USER_NOT_FOUND')) problem = 'One or more users were not found. Please check the usernames.';
    else problem = 'Some results could not be confirmed. Please review.';
  }
  return {
    ok,
    status,
    summary: `${status} for ${request.usernames.length} user(s), tenant ${request.tenant}`,
    message: ok ? previewReplyText(request, report) : previewAttentionText(request, report, problem),
    reportDir: reportDir ? path.relative(root, reportDir) : null,
  };
}

// Task definition for the job runner: parse the email body, then run a Workforce preview.
export function createWorkforcePreviewTask(root, { maxUsers = 20, runPreview = runWorkforcePreview, ...opts } = {}) {
  return {
    finish: 'preview',
    run: async ({ ticket }) => {
      let request;
      try {
        request = parseTaskRequest(ticket.description, { maxUsers });
      } catch (err) {
        if (!(err instanceof RequestError)) throw err;
        return {
          ok: false, status: 'REQUEST_INVALID', summary: err.message,
          message: [
            'The automation could not understand this request, so nothing was done. The ticket has been left open.',
            '',
            `Reason: ${err.message}`,
            '',
            'Please ask the requester to include these lines in the email:',
            REQUEST_TEMPLATE,
          ].join('\n'),
        };
      }
      return runPreview(root, request, opts);
    },
  };
}
