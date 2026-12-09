// Receives Zendesk trigger webhooks. Every request must carry a valid Zendesk signature:
// base64(HMAC-SHA256(secret, timestamp + rawBody)) in X-Zendesk-Webhook-Signature.
// Valid requests are answered 202 immediately; the ticket is processed in the background.
import crypto from 'node:crypto';
import http from 'node:http';

const MAX_BODY_BYTES = 16_000;        // Zendesk's trigger payload limit
const MAX_SKEW_MS = 60 * 60_000;      // reject signatures older/newer than 1 hour

export function signWebhook(secret, timestamp, rawBody) {
  return crypto.createHmac('sha256', secret).update(timestamp + rawBody).digest('base64');
}

export function verifyWebhook(secret, { signature, timestamp, rawBody, now = Date.now() }) {
  if (!secret || !signature || !timestamp) return { ok: false, reason: 'missing signature headers' };
  const ts = Date.parse(timestamp);
  if (Number.isNaN(ts) || Math.abs(now - ts) > MAX_SKEW_MS) return { ok: false, reason: 'timestamp outside allowed window' };
  const expected = Buffer.from(signWebhook(secret, timestamp, rawBody));
  const given = Buffer.from(String(signature));
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return { ok: false, reason: 'bad signature' };
  return { ok: true };
}

export function createWebhookServer({ secret, path, onTicket, log = console.log }) {
  if (!secret) throw new Error('ZENDESK_WEBHOOK_SECRET is empty.');
  return http.createServer((req, res) => {
    const reply = (status, text) => res.writeHead(status, { 'Content-Type': 'text/plain' }).end(text);
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== path) return reply(404, 'not found');
    if (req.method !== 'POST') return reply(405, 'method not allowed');

    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      if (res.writableEnded) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        // Finish sending the 413 before dropping the connection, so the client sees it.
        res.writeHead(413, { 'Content-Type': 'text/plain', Connection: 'close' }).end('payload too large', () => req.destroy());
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (res.writableEnded) return;
      const rawBody = Buffer.concat(chunks).toString('utf8');
      const check = verifyWebhook(secret, {
        signature: req.headers['x-zendesk-webhook-signature'],
        timestamp: req.headers['x-zendesk-webhook-signature-timestamp'],
        rawBody,
      });
      if (!check.ok) { log(`Rejected webhook: ${check.reason}.`); return reply(401, 'unauthorized'); }

      let ticketId;
      try { ticketId = String(JSON.parse(rawBody).ticket_id ?? ''); } catch { ticketId = ''; }
      if (!/^\d+$/.test(ticketId)) { log('Rejected webhook: body has no numeric ticket_id.'); return reply(400, 'ticket_id required'); }

      reply(202, 'accepted');
      log(`Webhook accepted for ticket #${ticketId}.`);
      onTicket(ticketId);
    });
  });
}
