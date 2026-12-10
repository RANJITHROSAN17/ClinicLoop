import { createHash } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import type Database from 'better-sqlite3';
import { normalizePhoneE164 } from '../domain/validation.js';
import { ClinicLoopError } from '../domain/errors.js';
import type { SchedulingService } from '../domain/scheduling.js';
import { createNextWaitlistOffer, type WaitlistOfferSummary } from '../domain/waitlist.js';
import type { OutboxDispatcher } from '../services/outbox.js';
import { maskPhone } from '../services/twilio-sms.js';
import { publicHttpUrl, validateTwilioSignature } from './twilio-signature.js';

export interface SmsWebhookDependencies {
  database: Database.Database;
  scheduling: SchedulingService;
  outboxDispatcher: OutboxDispatcher;
}

interface MatchingOffer {
  id: string;
  status: string;
  expires_at_utc: string;
}

interface ExpiredOfferCleanupResult {
  expiredOfferIds: string[];
  replacementOffers: WaitlistOfferSummary[];
}

function escapeXml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function twiml(message?: string): string {
  if (!message) return '<?xml version="1.0" encoding="UTF-8"?><Response/>';
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${escapeXml(message)}</Message></Response>`;
}

function publicBaseUrl(): string {
  return process.env.TWILIO_PUBLIC_BASE_URL?.trim() || 'https://example.invalid';
}

function signatureHeader(request: Request): string | undefined {
  const value = request.header('x-twilio-signature');
  return typeof value === 'string' ? value : undefined;
}

function bodyValue(request: Request, key: string): string | undefined {
  const body: unknown = request.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}

function claimHash(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}

function reply(response: Response, message?: string): void {
  response.status(200).set('Cache-Control', 'no-store').type('text/xml').send(twiml(message));
}

function invalidReply(response: Response): void {
  // Do not automatically send SMS for malformed or wrong-sender attempts.
  reply(response);
}

function expireSpecificOffer(database: Database.Database, offerId: string, now: Date): ExpiredOfferCleanupResult {
  const tx = database.transaction(() => {
    const offer = database.prepare(`
      SELECT o.id, o.waitlist_id, o.slot_id, o.status, o.expires_at_utc,
             s.appointment_type, s.starts_at_utc, s.ends_at_utc
      FROM waitlist_offers AS o JOIN slots AS s ON s.id = o.slot_id
      WHERE o.id = ?
    `).get(offerId) as {
      id: string; waitlist_id: string; slot_id: string; status: string; expires_at_utc: string;
      appointment_type: string; starts_at_utc: string; ends_at_utc: string;
    } | undefined;
    if (!offer || !['queued', 'sent'].includes(offer.status) || Date.parse(offer.expires_at_utc) > now.getTime()) {
      return { expiredOfferIds: [], replacementOffers: [] };
    }
    const nowIso = now.toISOString();
    const updated = database.prepare(`
      UPDATE waitlist_offers SET status = 'expired', responded_at_utc = ?
      WHERE id = ? AND status IN ('queued', 'sent') AND expires_at_utc <= ?
    `).run(nowIso, offer.id, nowIso);
    if (updated.changes !== 1) return { expiredOfferIds: [], replacementOffers: [] };
    database.prepare("UPDATE waitlist SET status = 'expired' WHERE id = ? AND status = 'offered'").run(offer.waitlist_id);
    database.prepare("UPDATE sms_outbox SET status = 'failed' WHERE idempotency_key = ? AND status = 'queued'")
      .run(`waitlist-offer:${offer.id}`);
    const released = database.prepare("UPDATE slots SET status = 'available' WHERE id = ? AND status = 'held'").run(offer.slot_id);
    const replacement = released.changes === 1 && Date.parse(offer.starts_at_utc) > now.getTime()
      ? createNextWaitlistOffer(database, {
        id: offer.slot_id,
        appointment_type: offer.appointment_type,
        starts_at_utc: offer.starts_at_utc,
        ends_at_utc: offer.ends_at_utc,
      }, now)
      : null;
    return { expiredOfferIds: [offer.id], replacementOffers: replacement ? [replacement] : [] };
  });
  return tx.immediate();
}

function matchingOffers(
  database: Database.Database,
  from: string,
  hash: string,
  statuses: readonly string[],
): MatchingOffer[] {
  const placeholders = statuses.map(() => '?').join(',');
  return database.prepare(`
    SELECT o.id, o.status, o.expires_at_utc
    FROM waitlist_offers AS o
    JOIN waitlist AS w ON w.id = o.waitlist_id
    WHERE w.patient_phone_e164 = ? AND o.claim_code_hash = ?
      AND o.status IN (${placeholders})
    ORDER BY o.created_at_utc ASC, o.id ASC
  `).all(from, hash, ...statuses) as MatchingOffer[];
}

export function registerSmsWebhooks(app: Express, dependencies: SmsWebhookDependencies): void {
  app.post('/sms/inbound', async (request: Request, response: Response) => {
    let requestUrl: string;
    try {
      requestUrl = publicHttpUrl(publicBaseUrl(), request.originalUrl);
    } catch {
      response.status(500).type('text/plain').send('SMS webhook configuration error.');
      return;
    }
    const body = typeof request.body === 'object' && request.body !== null
      ? request.body as Record<string, unknown>
      : {};
    const validSignature = validateTwilioSignature({
      signature: signatureHeader(request),
      publicUrl: requestUrl,
      params: body,
    });
    if (!validSignature) {
      response.status(403).type('text/plain').send('Forbidden');
      return;
    }

    let from: string;
    try { from = normalizePhoneE164(bodyValue(request, 'From')); }
    catch {
      console.warn('Rejected inbound SMS with invalid sender format.');
      invalidReply(response);
      return;
    }
    const text = bodyValue(request, 'Body') ?? '';
    const match = /^\s*YES\s+([A-F0-9]{8})\s*$/i.exec(text);
    if (!match?.[1]) {
      console.info(`Ignored unsupported inbound SMS from=${maskPhone(from)}.`);
      invalidReply(response);
      return;
    }
    const code = match[1].toUpperCase();
    const hash = claimHash(code);
    const now = new Date();
    const live = matchingOffers(dependencies.database, from, hash, ['queued', 'sent']);

    if (live.length > 1) {
      console.warn(`Rejected ambiguous waitlist claim from=${maskPhone(from)}.`);
      invalidReply(response);
      return;
    }

    if (live.length === 0) {
      const expired = matchingOffers(dependencies.database, from, hash, ['queued', 'sent'])
        .filter((offer) => Date.parse(offer.expires_at_utc) <= now.getTime());
      if (expired.length > 0) {
        try {
          const cleanup = expireSpecificOffer(dependencies.database, expired[0]!.id, now);
          await dependencies.outboxDispatcher.dispatchQueued();
          console.info(`Expired waitlist offer(s) cleaned count=${cleanup.expiredOfferIds.length} from=${maskPhone(from)}.`);
        } catch (error) {
          const detail = error instanceof Error ? error.message.replace(/[\r\n]/g, ' ').slice(0, 180) : 'unknown error';
          console.warn(`Waitlist expiry cleanup failed from=${maskPhone(from)} reason=${detail}.`);
        }
        reply(response, 'That waitlist offer has expired. A new offer may arrive if another matching slot becomes available.');
        return;
      }
      const alreadyAccepted = matchingOffers(dependencies.database, from, hash, ['accepted']);
      if (alreadyAccepted.length > 0) {
        reply(response, 'That waitlist offer has already been used. Your appointment remains confirmed.');
        return;
      }
      console.info(`Rejected invalid waitlist claim from=${maskPhone(from)}.`);
      invalidReply(response);
      return;
    }

    const offer = live[0]!;
    if (Date.parse(offer.expires_at_utc) <= now.getTime()) {
      try {
        const cleanup = expireSpecificOffer(dependencies.database, offer.id, now);
        await dependencies.outboxDispatcher.dispatchQueued();
        console.info(`Expired waitlist offer cleaned id=${offer.id} replacements=${cleanup.replacementOffers.length}.`);
      } catch (error) {
        const detail = error instanceof Error ? error.message.replace(/[\r\n]/g, ' ').slice(0, 180) : 'unknown error';
        console.warn(`Waitlist expiry cleanup failed offer=${offer.id} reason=${detail}.`);
      }
      reply(response, 'That waitlist offer has expired. A new offer may arrive if another matching slot becomes available.');
      return;
    }

    try {
      const accepted = dependencies.scheduling.acceptWaitlistOffer({ offerId: offer.id, claimCode: code }, from);
      const messageSid = bodyValue(request, 'MessageSid');
      const idempotencyKey = messageSid && /^[A-Za-z0-9:_-]{1,180}$/.test(messageSid)
        ? `sms-claim:${messageSid}`
        : `sms-claim:${accepted.offerId}`;
      const confirmation = dependencies.scheduling.sendConfirmation({
        appointmentId: accepted.appointmentId,
        event: 'waitlist_accepted',
        idempotencyKey,
      }, from);
      const dispatch = await dependencies.outboxDispatcher.dispatchQueued();
      if (dispatch.failedIds.includes(confirmation.outboxId)) {
        reply(response, 'Your earlier appointment slot is confirmed. We could not send the separate confirmation text, so please save this message and contact clinic staff if needed.');
        return;
      }
      reply(response);
    } catch (error) {
      if (error instanceof ClinicLoopError && ['OFFER_INVALID', 'OFFER_EXPIRED', 'OFFER_NOT_FOUND', 'SLOT_UNAVAILABLE'].includes(error.code)) {
        reply(response, 'That offer is no longer available. If it has already been claimed, your confirmed appointment will not be changed.');
        return;
      }
      console.warn(`Waitlist claim processing failed offer=${offer.id}.`);
      reply(response, 'We could not process that offer right now. Please contact clinic staff.');
    }
  });
}
