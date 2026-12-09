// Phase B: one read-only look at the Procare partner-details API.
// Usage: node scripts/procare-api-probe.mjs --identity-id "<ERP Code>" [--tenant staging]
//
// Sends exactly one POST (no retries) to PROCARE_API_URL with PROCARE_API_TOKEN.
// Only the staging tenant is allowed here. The token is never printed.
// The screen shows the response's shape (field names, list sizes, status/count/error values);
// the full body is saved owner-only under output/ for local comparison with the Procare UI.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { privateDir, safeName, timestamp, writeJson } from '../src/utils.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envPath = path.join(root, '.env');
if (fs.existsSync(envPath)) process.loadEnvFile(envPath);

const DEFAULT_URL = 'https://automation.excitel.in/partner-details';
const SHOW_VALUE = /status|total|count|page|message|error|found|success/i;

// Describes structure without dumping personal data: scalars are shown only for status-like keys.
export function describeShape(value, key = '(root)', depth = 0, lines = []) {
  const pad = '  '.repeat(depth);
  if (Array.isArray(value)) {
    lines.push(`${pad}${key}: array, ${value.length} item(s)`);
    const first = value.find((v) => v && typeof v === 'object');
    if (first && depth < 6) describeShape(first, '[first item]', depth + 1, lines);
  } else if (value && typeof value === 'object') {
    lines.push(`${pad}${key}: object`);
    if (depth < 6) for (const [k, v] of Object.entries(value)) describeShape(v, k, depth + 1, lines);
  } else {
    const shown = SHOW_VALUE.test(key) && value !== null && String(value).length <= 80 ? ` = ${JSON.stringify(value)}` : '';
    lines.push(`${pad}${key}: ${value === null ? 'null' : typeof value}${shown}`);
  }
  return lines;
}

async function main() {
  const { values } = parseArgs({ options: { 'identity-id': { type: 'string' }, tenant: { type: 'string', default: 'staging' } } });
  const identityId = values['identity-id']?.trim();
  if (!identityId) throw new Error('Pass the ERP Code: node scripts/procare-api-probe.mjs --identity-id "<ERP Code>"');
  if (values.tenant !== 'staging') throw new Error('This probe only allows --tenant staging (ERP deactivation runs against staging CoreHR).');
  const token = process.env.PROCARE_API_TOKEN?.trim();
  if (!token) throw new Error('Fill PROCARE_API_TOKEN in the local .env.');
  const url = new URL(process.env.PROCARE_API_URL?.trim() || DEFAULT_URL);
  if (url.protocol !== 'https:') throw new Error('PROCARE_API_URL must use https.');

  const started = Date.now();
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Basic ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ tenant: values.tenant, identity_id: identityId }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = null; }

  const dir = path.join(root, 'output', `${timestamp()}-procare-api-probe-${safeName(identityId)}`);
  await privateDir(dir);
  await writeJson(path.join(dir, 'response.json'), {
    request: { url: url.toString(), tenant: values.tenant, identity_id: identityId },
    response: { status: res.status, contentType: res.headers.get('content-type'), elapsedMs: Date.now() - started, json: body, text: body ? undefined : text.slice(0, 5000) },
  });

  console.log(`HTTP ${res.status} (${res.headers.get('content-type') ?? 'no content-type'}) in ${Date.now() - started} ms`);
  console.log(body ? describeShape(body).join('\n') : `Response is not JSON (${text.length} characters).`);
  console.log(`\nFull response saved (owner-only): ${path.relative(root, dir)}/response.json`);
  console.log('No changes were made anywhere; this was a single read request.');
}

main().catch((err) => {
  console.error(`Procare API probe failed: ${err.name === 'TimeoutError' ? 'no response within 30 seconds' : err.message}`);
  process.exitCode = 1;
});
