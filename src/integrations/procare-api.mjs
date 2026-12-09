// Procare partner-details API: replaces the browser steps that find a partner and read its
// employee usernames. Produces the same employee manifest the CoreHR step already uses.
//
// Request:  POST { tenant, identity_id }  (identity_id = numeric ERP Code / PMS ID)
// Response: { status: "success", tenant, filters, count, truncated, partners: [
//             { partner_name, partner_id, identity_id, status, employee_count,
//               employees: [{ username, full_name, status, status_id }] } ] }
// Not found: HTTP 404 { status: "error", message: "Partner not found" }
//
// Rules agreed for ERP deactivation:
//  - exactly one partner must match, and its status must be Inactive or Terminated;
//  - the list must be complete (truncated=false, employee_count = employees listed);
//  - only employees whose Procare status is Active are sent to CoreHR; Inactive and
//    Deleted employees are skipped and listed in the manifest.
import { StopError, hash, validUsername } from '../utils.mjs';

export const DEFAULT_PROCARE_API_URL = 'https://automation.excitel.in/partner-details';
export const API_TENANTS = ['staging', 'north', 'south'];
const ALLOWED_PARTNER_STATUSES = ['inactive', 'terminated'];
const EMPLOYEE_STATUS = { 1: 'active', 2: 'deleted', 3: 'inactive' };

export function validateIdentityId(value) {
  const id = String(value ?? '').trim();
  if (!/^\d{1,12}$/.test(id)) throw new StopError('INVALID_ERP_CODE', `ERP Code must be a number (got ${JSON.stringify(id)}).`);
  return id;
}

// One request, no retries. Returns { httpStatus, body }. Never logs the token.
export async function fetchPartnerDetails({ identityId, tenant, token, url = DEFAULT_PROCARE_API_URL, fetchImpl = fetch, timeoutMs = 30_000 }) {
  if (!API_TENANTS.includes(tenant)) throw new StopError('INVALID_TENANT', `Tenant must be one of ${API_TENANTS.join(', ')}.`);
  if (!token) throw new StopError('API_CONFIG', 'Fill PROCARE_API_TOKEN in the local .env.');
  const target = new URL(url);
  if (target.protocol !== 'https:') throw new StopError('API_CONFIG', 'PROCARE_API_URL must use https.');
  const id = validateIdentityId(identityId);
  let res;
  try {
    res = await fetchImpl(target, {
      method: 'POST',
      headers: { Authorization: `Basic ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ tenant, identity_id: id }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new StopError('API_UNREACHABLE', err.name === 'TimeoutError' ? `Procare API gave no response within ${timeoutMs / 1000} seconds.` : `Procare API could not be reached: ${err.message}`);
  }
  let body = null;
  try { body = await res.json(); } catch { /* handled below */ }
  return { httpStatus: res.status, body };
}

// Validates the response and builds the employee manifest. Throws StopError on anything unsafe.
export function buildManifestFromApi({ httpStatus, body }, { identityId, tenant, maxEmployees }) {
  const id = validateIdentityId(identityId);
  if (httpStatus === 401 || httpStatus === 403) throw new StopError('API_AUTH', `Procare API refused the token (HTTP ${httpStatus}). Check PROCARE_API_TOKEN.`);
  if (httpStatus === 404 || (body?.status === 'error' && /not found/i.test(body?.message ?? ''))) {
    throw new StopError('PARTNER_NOT_FOUND', `No partner with ERP Code ${id} in the ${tenant} tenant.`);
  }
  if (httpStatus !== 200 || !body || typeof body !== 'object') throw new StopError('API_ERROR', `Procare API returned HTTP ${httpStatus}${body?.message ? `: ${body.message}` : ''}.`);
  if (body.status !== 'success') throw new StopError('API_ERROR', `Procare API reported "${body.status}"${body.message ? `: ${body.message}` : ''}.`);
  if (body.tenant !== tenant) throw new StopError('API_MISMATCH', `Asked for tenant ${tenant} but the API answered for ${body.tenant}.`);
  if (String(body.filters?.identity_id ?? '') !== id) throw new StopError('API_MISMATCH', 'The API answered for a different ERP Code.');

  const partners = Array.isArray(body.partners) ? body.partners : [];
  if (body.count === 0 || partners.length === 0) throw new StopError('PARTNER_NOT_FOUND', `No partner with ERP Code ${id} in the ${tenant} tenant.`);
  if (body.count !== 1 || partners.length !== 1) throw new StopError('AMBIGUOUS_PARTNER', `ERP Code ${id} matched ${Math.max(body.count ?? 0, partners.length)} partners; exactly one is required.`);
  if (body.truncated !== false) throw new StopError('INCOMPLETE_LIST', 'The API marked the result as truncated; the employee list may be incomplete.');

  const p = partners[0];
  if (String(p.identity_id) !== id) throw new StopError('API_MISMATCH', `The returned partner has ERP Code ${p.identity_id}, expected ${id}.`);
  if (!p.partner_name || p.partner_id === undefined || p.partner_id === null) throw new StopError('API_MISMATCH', 'The returned partner has no name or Procare ID.');
  const partnerStatus = String(p.status ?? '').trim();
  if (!ALLOWED_PARTNER_STATUSES.includes(partnerStatus.toLowerCase())) {
    throw new StopError(partnerStatus.toLowerCase() === 'active' ? 'PARTNER_ACTIVE' : 'PARTNER_STATUS_NOT_ALLOWED',
      `Partner "${p.partner_name}" (ERP Code ${id}) status is "${partnerStatus}". Only Inactive or Terminated partners can be processed.`);
  }

  const employees = Array.isArray(p.employees) ? p.employees : null;
  if (!employees || p.employee_count !== employees.length) {
    throw new StopError('INCOMPLETE_LIST', `The API reports ${p.employee_count} employees but listed ${employees?.length ?? 0}.`);
  }

  const seen = new Set();
  const usernames = [];
  const skipped = [];
  for (const e of employees) {
    const username = validUsername(e?.username);
    if (seen.has(username.toLowerCase())) throw new StopError('DUPLICATE_USERNAME', `Username ${username} appears more than once (ignoring case); review the partner in Procare.`);
    seen.add(username.toLowerCase());
    const byId = EMPLOYEE_STATUS[e.status_id];
    const byText = String(e.status ?? '').trim().toLowerCase();
    if (!byId || byId !== byText) throw new StopError('UNKNOWN_EMPLOYEE_STATUS', `Employee ${username} has an unexpected status "${e.status}" (id ${e.status_id}).`);
    if (byId === 'active') usernames.push(username);
    else skipped.push({ username, status: e.status });
  }
  if (!usernames.length) throw new StopError('NO_ACTIVE_EMPLOYEES', `Partner "${p.partner_name}" has no Active employees in Procare; nothing to deactivate.`);
  if (usernames.length > maxEmployees) {
    throw new StopError('BATCH_TOO_LARGE', `${usernames.length} Active employees found (limit ${maxEmployees}). Review the partner and raise maxEmployees only if intended.`);
  }

  return {
    schemaVersion: 1,
    environment: tenant === 'staging' ? 'staging' : 'production',
    source: 'procare-api',
    collectedAt: new Date().toISOString(),
    partner: { name: p.partner_name, id: String(p.partner_id), identityId: id, status: partnerStatus, tenant },
    usernames,
    skipped,
    totals: { listed: employees.length, active: usernames.length, skipped: skipped.length },
    completeness: 'api-count-verified',
    datasetHash: hash({ partnerId: String(p.partner_id), usernames }),
  };
}
