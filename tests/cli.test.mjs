import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { APPS } from '../src/browser.mjs';
import { tempDir, testConfig } from './fixtures.mjs';

const run = promisify(execFile);
const fixturesUrl = new URL('./fixtures.mjs', import.meta.url).href;
const realApiUrl = new URL('../src/integrations/procare-api.mjs', import.meta.url).href;

function apiBody(partnerStatus, tenant) {
  return {
    status: 'success', tenant, filters: { identity_id: '40057', partner_name: null }, count: 1, truncated: false,
    partners: [{ partner_name: 'Partner 4', partner_id: 5387, identity_id: 40057, status: partnerStatus, employee_count: 2, employees: [
      { username: 'alpha', full_name: 'Alpha', status: 'Active', status_id: 1 },
      { username: 'beta', full_name: 'Beta', status: 'Inactive', status_id: 3 }
    ] }]
  };
}

// Private copy of src/: the real CLI, task runner, CoreHR processor and report writer run;
// only browser creation (offline DOM fixture) and the API request (fixed body) are replaced.
async function prepare({ partnerStatus = 'Inactive', apiFails = false, logoutFails = false } = {}) {
  const root = await tempDir();
  await fs.cp(new URL('../src/', import.meta.url), path.join(root, 'src'), { recursive: true });
  await fs.mkdir(path.join(root, 'config'));
  const config = await testConfig();
  await fs.writeFile(path.join(root, 'config/staging.json'), JSON.stringify(config));
  const production = JSON.parse(await fs.readFile(new URL('../config/production.json', import.meta.url), 'utf8'));
  await fs.writeFile(path.join(root, 'config/production.json'), JSON.stringify({ ...config, origins: production.origins }));
  await fs.writeFile(path.join(root, '.env'), 'PROCARE_API_TOKEN=test-token\n');
  await fs.writeFile(path.join(root, 'src/browser.mjs'), `
    import fs from 'node:fs/promises';
    import path from 'node:path';
    import { testBrowser, corehrFixture } from ${JSON.stringify(fixturesUrl)};
    export const APPS = ${JSON.stringify(APPS)};
    export { assertStagingPage, appOrigin, erpOrigins } from ${JSON.stringify(new URL('../src/browser.mjs', import.meta.url).href)};
    export async function createSession(kind, config, root) {
      const event = value => fs.appendFile(path.join(root, 'events.jsonl'), JSON.stringify(value) + '\\n');
      if (kind !== 'corehr') { await event({ kind, action: 'UNEXPECTED_SESSION' }); throw new Error('Only CoreHR may open a browser for ERP deactivation'); }
      const browser = await testBrowser();
      const fixture = await corehrFixture(browser);
      return { ...fixture.session, kind,
        async ensureLogin() {},
        async logout() {
          await event({ kind, action: 'logout' });
          if (${logoutFails}) throw new Error('Fixture logout failure');
          return { application: kind, outcome: 'SIGNED_OUT_VERIFIED', message: 'Fixture signed out' };
        },
        async close() {
          await event({ kind, action: 'close' });
          try { if (fixture.state) await fs.writeFile(path.join(root, 'corehr-state.json'), JSON.stringify(fixture.state)); await fixture.context.close(); }
          finally { await browser.close(); }
        } };
    }
  `);
  await fs.writeFile(path.join(root, 'src/integrations/procare-api.mjs'), `
    import fs from 'node:fs/promises';
    import path from 'node:path';
    import { StopError } from '../utils.mjs';
    export { buildManifestFromApi, validateIdentityId, DEFAULT_PROCARE_API_URL, API_TENANTS } from ${JSON.stringify(realApiUrl)};
    export async function fetchPartnerDetails(request) {
      await fs.writeFile(path.join(${JSON.stringify(root)}, 'api-request.json'), JSON.stringify({ ...request, token: request.token ? 'present' : 'missing' }));
      if (${apiFails}) throw new StopError('API_UNREACHABLE', 'Fixture API is unreachable.');
      return { httpStatus: 200, body: { ...${JSON.stringify(apiBody(partnerStatus, 'staging'))}, tenant: request.tenant } };
    }
  `);
  return root;
}
const cli = root => path.join(root, 'src/cli.mjs');
const readJson = file => fs.readFile(file, 'utf8').then(JSON.parse);
const readEvents = async root => (await fs.readFile(path.join(root, 'events.jsonl'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(JSON.parse);
const outputOf = async root => { const [directory] = await fs.readdir(path.join(root, 'output')); return { name: directory, path: path.join(root, 'output', directory) }; };

for (const scenario of [
  { name: 'default preview saves nothing', apply: false },
  { name: '--apply saves once', apply: true },
  { name: 'explicit ERP task dispatch preserves preview behavior', apply: false, explicitTask: true }
]) {
  test(`CLI ${scenario.name}; only Active employees reach CoreHR and no Procare browser opens`, async () => {
    const root = await prepare();
    try {
      const args = [cli(root), '--erp-code', '40057', '--partner', 'Partner 4'];
      if (scenario.explicitTask) args.push('--task', 'erp-deactivation');
      if (scenario.apply) args.push('--apply');
      const { stdout, stderr } = await run(process.execPath, args, { timeout: 20000 });
      assert.equal(stderr, '');
      assert.doesNotMatch(stdout, /Type DEACTIVATE|anything else to cancel|confirmation required/);
      assert.match(stdout, /Partner status: Inactive/);
      assert.match(stdout, /skipped beta \(Inactive in Procare\)/);
      const request = await readJson(path.join(root, 'api-request.json'));
      assert.deepEqual({ identityId: request.identityId, tenant: request.tenant, token: request.token }, { identityId: '40057', tenant: 'staging', token: 'present' });
      const output = await outputOf(root);
      assert.match(output.name, /-erp-40057$/);
      const report = await readJson(path.join(output.path, 'report.json'));
      const manifest = await readJson(path.join(output.path, 'employees.json'));
      const state = await readJson(path.join(root, 'corehr-state.json'));
      assert.equal(report.source, 'procare-api');
      assert.equal(report.status, 'COMPLETED');
      assert.equal(report.mode, scenario.apply ? 'apply' : 'dry-run');
      assert.deepEqual(report.results.map(row => [row.username, row.outcome, row.saveAttempted]), [['alpha', scenario.apply ? 'DEACTIVATED_VERIFIED' : 'DRY_RUN_ACTIVE', scenario.apply]]);
      assert.deepEqual(report.skipped, [{ username: 'beta', status: 'Inactive' }]);
      assert.equal(manifest.partner.identityId, '40057');
      assert.deepEqual(state.saves, scenario.apply ? ['alpha'] : []);
      assert.deepEqual(report.cleanup.results.map(row => row.outcome), ['SIGNED_OUT_VERIFIED']);
      assert.deepEqual(await readEvents(root), [{ kind: 'corehr', action: 'logout' }, { kind: 'corehr', action: 'close' }]);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
}

test('CLI production run sends the selected tenant to the API', async () => {
  const root = await prepare();
  try {
    await run(process.execPath, [cli(root), '--environment', 'production', '--tenant', 'south', '--erp-code', '40057'], { timeout: 20000 });
    assert.equal((await readJson(path.join(root, 'api-request.json'))).tenant, 'south');
    assert.match((await outputOf(root)).name, /-production-south-erp-40057$/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('CLI logout failure preserves successful employee results', async () => {
  const root = await prepare({ logoutFails: true });
  try {
    const error = await run(process.execPath, [cli(root), '--erp-code', '40057', '--apply'], { timeout: 20000 }).catch(error => error);
    assert.equal(error.code, 3);
    const report = await readJson(path.join((await outputOf(root)).path, 'report.json'));
    assert.equal(report.status, 'COMPLETED');
    assert.equal(report.results[0].outcome, 'DEACTIVATED_VERIFIED');
    assert.equal(report.cleanup.status, 'COMPLETED_WITH_ERRORS');
    assert.deepEqual(report.cleanup.results.map(row => row.outcome), ['LOGOUT_FAILED']);
    assert.deepEqual(await readEvents(root), [{ kind: 'corehr', action: 'logout' }, { kind: 'corehr', action: 'close' }]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

for (const [name, options, code] of [
  ['API failure', { apiFails: true }, 'API_UNREACHABLE'],
  ['Active partner', { partnerStatus: 'Active' }, 'PARTNER_ACTIVE']
]) {
  test(`CLI ${name} stops before CoreHR opens and records the error`, async () => {
    const root = await prepare(options);
    try {
      const error = await run(process.execPath, [cli(root), '--erp-code', '40057'], { timeout: 20000 }).catch(error => error);
      assert.equal(error.code, 1);
      assert.match(error.stderr, new RegExp(`STOPPED: ${code}`));
      assert.equal((await readJson(path.join((await outputOf(root)).path, 'error.json'))).code, code);
      assert.deepEqual(await readEvents(root), []);
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
}

test('CLI partner name mismatch stops before CoreHR opens', async () => {
  const root = await prepare();
  try {
    const error = await run(process.execPath, [cli(root), '--erp-code', '40057', '--partner', 'Someone Else'], { timeout: 20000 }).catch(error => error);
    assert.equal(error.code, 1);
    assert.match(error.stderr, /STOPPED: PARTNER_NAME_MISMATCH/);
    assert.deepEqual(await readEvents(root), []);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('CLI login-only signs in to CoreHR only', async () => {
  const root = await prepare();
  try {
    await run(process.execPath, [cli(root), '--login-only'], { timeout: 20000 });
    assert.deepEqual(await readEvents(root), [{ kind: 'corehr', action: 'close' }]);
    await assert.rejects(fs.access(path.join(root, 'api-request.json')));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('CLI argument checks fail before any request or browser', async () => {
  const root = await prepare();
  try {
    for (const [args, pattern] of [
      [[], /INVALID_ERP_CODE/],
      [['--erp-code', 'TestDani Stage'], /ERP Code must be a number/],
      [['--erp-code', '40057', '--tenant', 'north'], /WRONG_ENVIRONMENT/],
      [['--environment', 'production', '--erp-code', '40057'], /TENANT_REQUIRED/],
      [['--erp-code', '40057', '--pagination', 'auto'], /pagination/]
    ]) {
      const error = await run(process.execPath, [cli(root), ...args], { timeout: 20000 }).catch(error => error);
      assert.equal(error.code, 1, args.join(' '));
      assert.match(error.stderr, pattern, args.join(' '));
    }
    await assert.rejects(fs.access(path.join(root, 'api-request.json')));
    assert.deepEqual(await readEvents(root), []);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
