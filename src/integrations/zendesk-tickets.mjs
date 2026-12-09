// Completion step: one public reply + Solved, only for an allowed requester, exactly once.
//
// Duplicate protection: the reply, the Solved status and the COMPLETION_TAG are sent in
// one ticket update, so Zendesk applies all three or none. Any later run sees the tag and
// sends nothing, even if the earlier response was lost. safe_update makes Zendesk reject
// the update (409) if the ticket changed after we read it.
import { hasScope, ZendeskError, zendeskGet, zendeskRequest } from './zendesk-oauth.mjs';

export const COMPLETION_TAG = 'automation_completed';

export const TEST_COMPLETION_MESSAGE = [
  'Hello,',
  '',
  'This is a test reply from the Excitel support task automation. The test task completed successfully and this ticket has been marked as Solved.',
  '',
  'No action is needed from you.',
].join('\n');
const TICKET_TYPES = ['question', 'incident', 'problem', 'task'];

// Parses fields Zendesk requires before solving, e.g.
// type="question", custom="17537333158300=others,29967378979356=manav_kumar".
export function parseSolveFields({ type = '', custom = '' } = {}) {
  const t = type.trim().toLowerCase();
  if (t && !TICKET_TYPES.includes(t)) throw new ZendeskError('CONFIG', `ZENDESK_SOLVE_TYPE must be one of ${TICKET_TYPES.join(', ')}.`);
  const customFields = custom.split(',').map((x) => x.trim()).filter(Boolean).map((pair) => {
    const m = pair.match(/^(\d+)=(.+)$/);
    if (!m) throw new ZendeskError('CONFIG', `ZENDESK_SOLVE_FIELDS entry "${pair}" must look like FIELD_ID=tag_value.`);
    return { id: Number(m[1]), value: m[2].trim() };
  });
  return { type: t || null, customFields };
}

// Fixed CC list for completion replies, e.g. "a@excitel.com, b@excitel.com".
// If allowedDomains is non-empty, every address must be in one of those domains.
export function parseCcList(list = '', allowedDomains = '') {
  const domains = allowedDomains.split(',').map((d) => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean);
  const emails = [...new Set(list.split(',').map((e) => e.trim().toLowerCase()).filter(Boolean))];
  for (const email of emails) {
    if (!/^[^\s@,;<>]+@[^\s@,;<>]+\.[a-z]{2,}$/i.test(email)) throw new ZendeskError('CONFIG', `ZENDESK_REPLY_CC entry "${email}" is not a valid email address.`);
    if (domains.length && !domains.includes(email.split('@')[1])) {
      throw new ZendeskError('CONFIG', `ZENDESK_REPLY_CC entry "${email}" is outside ZENDESK_REPLY_CC_DOMAINS (${domains.join(', ')}).`);
    }
  }
  return emails;
}

const normalize = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

// matches: optional check that replaces the requester lock (used by reply-and-solve rules).
export function decideCompletion(ticket, ticketId, allowedRequesterId, matches) {
  if (String(ticket?.id) !== String(ticketId)) {
    return { action: 'refuse', reason: `Zendesk returned ticket ${ticket?.id}, expected ${ticketId}.` };
  }
  if (matches) {
    if (!matches(ticket)) return { action: 'refuse', reason: 'Ticket no longer matches its rule (sender, subject or text); nothing will be sent.' };
  } else if (!allowedRequesterId) {
    return { action: 'refuse', reason: 'ZENDESK_ALLOWED_REQUESTER_ID is empty; writes are disabled.' };
  } else if (String(ticket.requester_id) !== String(allowedRequesterId)) {
    return { action: 'refuse', reason: `Requester ${ticket.requester_id} is not the allowed test requester; nothing will be sent.` };
  }
  if ((ticket.tags ?? []).includes(COMPLETION_TAG)) {
    return { action: 'already_done', reason: `Ticket already has the "${COMPLETION_TAG}" tag; the reply was sent before. Nothing will be sent.` };
  }
  if (['solved', 'closed'].includes(ticket.status)) {
    return { action: 'refuse', reason: `Ticket is already ${ticket.status} without the automation tag; nothing will be sent.` };
  }
  return { action: 'complete', reason: 'Eligible: allowed requester, not yet completed.' };
}

async function countMatchingPublicComments(cfg, record, ticketId, message) {
  const want = normalize(message);
  let count = 0;
  let next = `/tickets/${ticketId}/comments.json`;
  while (next) {
    const page = await zendeskGet(cfg, record, next);
    // Zendesk may append the agent's signature, so match replies that start with our message.
    count += (page.comments ?? []).filter((c) => c.public && normalize(c.plain_body ?? c.body).startsWith(want)).length;
    next = page.next_page ? new URL(page.next_page).pathname.replace(/^\/api\/v2/, '') + new URL(page.next_page).search : null;
  }
  return count;
}

// apply=false: read-only preview. apply=true: send the update, then verify it by re-reading.
export async function completeTicket(cfg, record, ticketId, { allowedRequesterId, matches, message, apply = false, solveFields = { type: null, customFields: [] }, ccEmails = [] }) {
  if (!normalize(message)) throw new ZendeskError('CONFIG', 'Completion message is empty.');
  if (apply && !hasScope(record, 'tickets:write')) {
    throw new ZendeskError('SCOPE', 'The saved token lacks tickets:write. Set ZENDESK_SCOPES="tickets:read tickets:write" and run with --login.');
  }

  const { ticket } = await zendeskGet(cfg, record, `/tickets/${ticketId}.json`);
  const decision = decideCompletion(ticket, ticketId, allowedRequesterId, matches);
  if (decision.action !== 'complete' || !apply) return { ...decision, ticket, applied: false };

  await zendeskRequest(cfg, record, 'PUT', `/tickets/${ticketId}.json`, {
    ticket: {
      comment: { body: message, public: true },
      status: 'solved',
      ...(solveFields.type ? { type: solveFields.type } : {}),
      ...(solveFields.priority ? { priority: solveFields.priority } : {}),
      ...(solveFields.assigneeId ? { assignee_id: solveFields.assigneeId } : {}),
      ...(solveFields.customFields.length ? { custom_fields: solveFields.customFields } : {}),
      ...(ccEmails.length ? { email_ccs: ccEmails.map((user_email) => ({ user_email, action: 'put' })) } : {}),
      tags: [...new Set([...(ticket.tags ?? []), COMPLETION_TAG])],
      safe_update: true,
      updated_stamp: ticket.updated_at,
    },
  });

  const { ticket: after } = await zendeskGet(cfg, record, `/tickets/${ticketId}.json`);
  const replies = await countMatchingPublicComments(cfg, record, ticketId, message);
  const fieldsOk = (!solveFields.type || after.type === solveFields.type)
    && (!solveFields.priority || after.priority === solveFields.priority)
    && (!solveFields.assigneeId || String(after.assignee_id) === String(solveFields.assigneeId))
    && solveFields.customFields.every((f) => String((after.custom_fields ?? []).find((c) => c.id === f.id)?.value) === f.value);
  const verified = after.status === 'solved' && (after.tags ?? []).includes(COMPLETION_TAG) && replies === 1 && fieldsOk;
  if (!verified) {
    // Do not retry automatically: the tag (if present) already blocks a duplicate reply.
    throw new ZendeskError('VERIFY', `Update sent but verification failed: status=${after.status}, tag=${(after.tags ?? []).includes(COMPLETION_TAG)}, matching public replies=${replies}, solve fields match=${fieldsOk}. Check ticket #${ticketId} in Zendesk before rerunning.`);
  }
  // CCs are checked by count only (mapping ids to emails would need users:read). A shortfall is
  // reported as a warning: the reply and Solved status are already verified at this point.
  const ccWarning = ccEmails.length && (after.email_cc_ids ?? []).length < ccEmails.length
    ? `Expected ${ccEmails.length} CC(s) but the ticket shows ${(after.email_cc_ids ?? []).length}; check the CCs on ticket #${ticketId}.`
    : null;
  return { action: 'completed', reason: 'Reply posted once and ticket marked Solved; verified by re-reading.', ticket: after, applied: true, ccWarning };
}

// ---- Preview-only mode: internal note, ticket stays open --------------------------------

export const PREVIEW_TAG = 'automation_previewed';

export function decidePreview(ticket, ticketId, allowedRequesterId) {
  if (String(ticket?.id) !== String(ticketId)) return { action: 'refuse', reason: `Zendesk returned ticket ${ticket?.id}, expected ${ticketId}.` };
  if (!allowedRequesterId) return { action: 'refuse', reason: 'ZENDESK_ALLOWED_REQUESTER_ID is empty; automation is disabled.' };
  if (String(ticket.requester_id) !== String(allowedRequesterId)) {
    return { action: 'refuse', reason: `Requester ${ticket.requester_id} is not the allowed test requester; nothing will be run.` };
  }
  for (const tag of [PREVIEW_TAG, COMPLETION_TAG]) {
    if ((ticket.tags ?? []).includes(tag)) return { action: 'already_done', reason: `Ticket already has the "${tag}" tag; it was handled before.` };
  }
  if (['solved', 'closed'].includes(ticket.status)) return { action: 'refuse', reason: `Ticket is already ${ticket.status}; nothing will be run.` };
  return { action: 'preview', reason: 'Eligible: allowed requester, not yet previewed.' };
}

async function countMatchingNotes(cfg, record, ticketId, body) {
  const want = normalize(body);
  let count = 0;
  let next = `/tickets/${ticketId}/comments.json`;
  while (next) {
    const page = await zendeskGet(cfg, record, next);
    count += (page.comments ?? []).filter((c) => !c.public && normalize(c.plain_body ?? c.body).startsWith(want)).length;
    next = page.next_page ? new URL(page.next_page).pathname.replace(/^\/api\/v2/, '') + new URL(page.next_page).search : null;
  }
  return count;
}

// Posts one internal note and the preview tag in a single update; status is not changed.
export async function postPreviewNote(cfg, record, ticketId, { allowedRequesterId, body }) {
  if (!normalize(body)) throw new ZendeskError('CONFIG', 'Preview note is empty.');
  if (!hasScope(record, 'tickets:write')) throw new ZendeskError('SCOPE', 'The saved token lacks tickets:write.');
  const { ticket } = await zendeskGet(cfg, record, `/tickets/${ticketId}.json`);
  const decision = decidePreview(ticket, ticketId, allowedRequesterId);
  if (decision.action !== 'preview') return { ...decision, ticket, applied: false };

  await zendeskRequest(cfg, record, 'PUT', `/tickets/${ticketId}.json`, {
    ticket: {
      comment: { body, public: false },
      tags: [...new Set([...(ticket.tags ?? []), PREVIEW_TAG])],
      safe_update: true,
      updated_stamp: ticket.updated_at,
    },
  });
  const { ticket: after } = await zendeskGet(cfg, record, `/tickets/${ticketId}.json`);
  const notes = await countMatchingNotes(cfg, record, ticketId, body);
  if (!(after.tags ?? []).includes(PREVIEW_TAG) || notes !== 1) {
    throw new ZendeskError('VERIFY', `Note sent but verification failed: tag=${(after.tags ?? []).includes(PREVIEW_TAG)}, matching internal notes=${notes}. Check ticket #${ticketId}.`);
  }
  return { action: 'noted', reason: 'Internal preview note posted once; ticket left open.', ticket: after, applied: true };
}
