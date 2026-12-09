import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildManifestFromApi, fetchPartnerDetails, validateIdentityId } from '../src/integrations/procare-api.mjs';

// Synthetic data shaped like the real staging responses (no real names or usernames).
function okBody({ status = 'Terminated', employees, ...over } = {}) {
  const list = employees ?? [
    { username: 'agent.one', full_name: 'Agent One', status: 'Active', status_id: 1 },
    { username: 'Agent.Two', full_name: 'Agent Two', status: 'Active', status_id: 1 },
    { username: 'agent.three', full_name: 'Agent Three', status: 'Inactive', status_id: 3 },
    { username: 'agent.four', full_name: 'Agent Four', status: 'Deleted', status_id: 2 },
  ];
  return {
    status: 'success', tenant: 'staging', filters: { identity_id: '40152', partner_name: null }, count: 1, truncated: false,
    partners: [{ partner_name: 'Example Partner', partner_id: 6676, identity_id: 40152, status, employees: list, employee_count: list.length }],
    ...over,
  };
}
const ctx = { identityId: '40152', tenant: 'staging', maxEmployees: 100 };
const build = (body, httpStatus = 200, c = ctx) => buildManifestFromApi({ httpStatus, body }, c);
const stopCode = (fn) => { try { fn(); } catch (err) { return err.code; } return 'NO_ERROR'; };

test('Terminated/Inactive partner: only Active employees are sent on, others listed as skipped', () => {
  for (const status of ['Terminated', 'inactive', ' INACTIVE ']) {
    const m = build(okBody({ status }));
    assert.deepEqual(m.usernames, ['agent.one', 'Agent.Two']); // exact case kept
    assert.deepEqual(m.skipped, [{ username: 'agent.three', status: 'Inactive' }, { username: 'agent.four', status: 'Deleted' }]);
    assert.deepEqual(m.totals, { listed: 4, active: 2, skipped: 2 });
    assert.deepEqual(m.partner, { name: 'Example Partner', id: '6676', identityId: '40152', status: status.trim(), tenant: 'staging' });
    assert.equal(m.environment, 'staging');
    assert.equal(m.source, 'procare-api');
  }
});

test('partner status other than Inactive/Terminated stops before CoreHR', () => {
  assert.equal(stopCode(() => build(okBody({ status: 'Active' }))), 'PARTNER_ACTIVE');
  assert.equal(stopCode(() => build(okBody({ status: 'Suspended' }))), 'PARTNER_STATUS_NOT_ALLOWED');
  assert.equal(stopCode(() => build(okBody({ status: '' }))), 'PARTNER_STATUS_NOT_ALLOWED');
});

test('not found, auth and API errors stop clearly', () => {
  const notFound = { status: 'error', message: 'Partner not found', tenant: 'staging', filters: { identity_id: '40152', partner_name: null } };
  assert.equal(stopCode(() => build(notFound, 404)), 'PARTNER_NOT_FOUND');
  assert.equal(stopCode(() => build(okBody({ count: 0, partners: [] }))), 'PARTNER_NOT_FOUND');
  assert.equal(stopCode(() => build(null, 401)), 'API_AUTH');
  assert.equal(stopCode(() => build(null, 500)), 'API_ERROR');
  assert.equal(stopCode(() => build({ status: 'error', message: 'boom' }, 200)), 'API_ERROR');
});

test('ambiguous, truncated, incomplete or mismatched answers stop', () => {
  const two = okBody();
  two.count = 2; two.partners = [two.partners[0], { ...two.partners[0], partner_id: 7 }];
  assert.equal(stopCode(() => build(two)), 'AMBIGUOUS_PARTNER');
  assert.equal(stopCode(() => build(okBody({ truncated: true }))), 'INCOMPLETE_LIST');
  const short = okBody(); short.partners[0].employee_count = 5;
  assert.equal(stopCode(() => build(short)), 'INCOMPLETE_LIST');
  assert.equal(stopCode(() => build(okBody({ tenant: 'north' }))), 'API_MISMATCH');
  assert.equal(stopCode(() => build(okBody({ filters: { identity_id: '1' } }))), 'API_MISMATCH');
  const otherPartner = okBody(); otherPartner.partners[0].identity_id = 1;
  assert.equal(stopCode(() => build(otherPartner)), 'API_MISMATCH');
});

test('bad employee data stops instead of guessing', () => {
  const emp = (username, status = 'Active', status_id = 1) => ({ username, full_name: 'x', status, status_id });
  assert.equal(stopCode(() => build(okBody({ employees: [emp('a.b'), emp('A.B')] }))), 'DUPLICATE_USERNAME');
  assert.equal(stopCode(() => build(okBody({ employees: [emp('a b')] }))), 'INVALID_USERNAME');
  assert.equal(stopCode(() => build(okBody({ employees: [emp('')] }))), 'INVALID_USERNAME');
  assert.equal(stopCode(() => build(okBody({ employees: [emp('a.b', 'Suspended', 4)] }))), 'UNKNOWN_EMPLOYEE_STATUS');
  assert.equal(stopCode(() => build(okBody({ employees: [emp('a.b', 'Active', 3)] }))), 'UNKNOWN_EMPLOYEE_STATUS');
  assert.equal(stopCode(() => build(okBody({ employees: [emp('a.b', 'Inactive', 3)] }))), 'NO_ACTIVE_EMPLOYEES');
  assert.equal(stopCode(() => build(okBody({ employees: [] }))), 'NO_ACTIVE_EMPLOYEES');
  assert.equal(stopCode(() => build(okBody(), 200, { ...ctx, maxEmployees: 1 })), 'BATCH_TOO_LARGE');
});

test('ERP Code and tenant are validated before any request', async () => {
  assert.equal(validateIdentityId(' 40152 '), '40152');
  for (const bad of ['', 'TestDani Stage', '12a', '-1']) assert.equal(stopCode(() => validateIdentityId(bad)), 'INVALID_ERP_CODE');
  let called = 0;
  const fetchImpl = async () => { called += 1; return new Response('{}'); };
  await assert.rejects(fetchPartnerDetails({ identityId: '1', tenant: 'east', token: 't', fetchImpl }), { code: 'INVALID_TENANT' });
  await assert.rejects(fetchPartnerDetails({ identityId: '1', tenant: 'staging', token: '', fetchImpl }), { code: 'API_CONFIG' });
  await assert.rejects(fetchPartnerDetails({ identityId: 'x', tenant: 'staging', token: 't', fetchImpl }), { code: 'INVALID_ERP_CODE' });
  await assert.rejects(fetchPartnerDetails({ identityId: '1', tenant: 'staging', token: 't', url: 'http://insecure.example', fetchImpl }), { code: 'API_CONFIG' });
  assert.equal(called, 0);
});

test('request body and headers match the agreed API contract', async () => {
  let seen;
  const fetchImpl = async (url, init) => { seen = { url: String(url), ...init }; return new Response(JSON.stringify(okBody()), { status: 200 }); };
  const r = await fetchPartnerDetails({ identityId: '40152', tenant: 'staging', token: 'tok', fetchImpl });
  assert.equal(seen.url, 'https://automation.excitel.in/partner-details');
  assert.equal(seen.method, 'POST');
  assert.equal(seen.headers.Authorization, 'Basic tok');
  assert.deepEqual(JSON.parse(seen.body), { tenant: 'staging', identity_id: '40152' });
  assert.equal(r.httpStatus, 200);
  const failing = async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); };
  await assert.rejects(fetchPartnerDetails({ identityId: '1', tenant: 'staging', token: 't', fetchImpl: failing }), { code: 'API_UNREACHABLE' });
});
