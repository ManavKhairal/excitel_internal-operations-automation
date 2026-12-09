// Reply-and-solve rules for known automated emails (config/zendesk-rules.json).
// A rule matches only an email ticket whose sender address, subject and a body phrase all
// match exactly (case and spacing aside). No task runs: the rule's reply is posted, its
// fields are set and the ticket is marked Solved, through the same verified completion step.
import fs from 'node:fs/promises';
import { ZendeskError } from './zendesk-oauth.mjs';
import { parseCcList } from './zendesk-tickets.mjs';

const TYPES = ['question', 'incident', 'problem', 'task'];
const PRIORITIES = ['low', 'normal', 'high', 'urgent'];
const normalize = (text) => String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

function invalid(name, message) {
  return new ZendeskError('CONFIG', `config/zendesk-rules.json rule "${name}": ${message}`);
}

export function validateRules(config) {
  if (!config || !Array.isArray(config.rules)) throw new ZendeskError('CONFIG', 'config/zendesk-rules.json must contain a "rules" list.');
  const names = new Set();
  return config.rules.map((rule, index) => {
    const name = typeof rule?.name === 'string' && /^[a-z0-9-]{1,60}$/.test(rule.name) ? rule.name : null;
    if (!name) throw new ZendeskError('CONFIG', `config/zendesk-rules.json rule ${index + 1} needs a name of lowercase letters, digits and dashes.`);
    if (names.has(name)) throw invalid(name, 'duplicate name.');
    names.add(name);
    const { from, subject, bodyIncludes } = rule.match ?? {};
    if (typeof from !== 'string' || !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(from.trim())) throw invalid(name, 'match.from must be one exact sender email address.');
    if (typeof subject !== 'string' || !normalize(subject)) throw invalid(name, 'match.subject is required.');
    if (typeof bodyIncludes !== 'string' || normalize(bodyIncludes).length < 10) throw invalid(name, 'match.bodyIncludes must be a phrase of at least 10 characters.');
    if (typeof rule.reply !== 'string' || !rule.reply.trim()) throw invalid(name, 'reply text is required.');
    const solve = rule.solve ?? {};
    if (solve.type !== undefined && !TYPES.includes(solve.type)) throw invalid(name, `solve.type must be one of ${TYPES.join(', ')}.`);
    if (solve.priority !== undefined && !PRIORITIES.includes(solve.priority)) throw invalid(name, `solve.priority must be one of ${PRIORITIES.join(', ')}.`);
    if (solve.assigneeId !== undefined && !Number.isSafeInteger(solve.assigneeId)) throw invalid(name, 'solve.assigneeId must be a numeric Zendesk user ID.');
    const customFields = Object.entries(solve.fields ?? {}).map(([id, value]) => {
      if (!/^\d+$/.test(id) || typeof value !== 'string' || !value.trim()) throw invalid(name, 'solve.fields must map numeric field IDs to tag values.');
      return { id: Number(id), value: value.trim() };
    });
    let ccEmails;
    try { ccEmails = parseCcList((rule.cc ?? []).join(',')); } catch (err) { throw invalid(name, err.message); }
    return {
      name,
      match: { from: from.trim().toLowerCase(), subject: normalize(subject), bodyIncludes: normalize(bodyIncludes) },
      message: rule.reply.trim(),
      solveFields: { type: solve.type ?? null, priority: solve.priority ?? null, assigneeId: solve.assigneeId ?? null, customFields },
      ccEmails,
    };
  });
}

export async function loadRules(filePath) {
  let raw;
  try { raw = await fs.readFile(filePath, 'utf8'); } catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  return validateRules(JSON.parse(raw));
}

// The sender address Zendesk recorded for an email ticket; null for any other channel.
export function senderOf(ticket) {
  if (ticket?.via?.channel !== 'email') return null;
  return String(ticket.via.source?.from?.address ?? '').trim().toLowerCase() || null;
}

export function ruleMatches(rule, ticket) {
  return senderOf(ticket) === rule.match.from
    && normalize(ticket.subject) === rule.match.subject
    && normalize(ticket.description).includes(rule.match.bodyIncludes);
}

export function matchRule(ticket, rules) {
  return rules.find((rule) => ruleMatches(rule, ticket)) ?? null;
}
