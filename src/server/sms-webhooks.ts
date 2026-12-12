import { demoLimits, reserveSms } from './limits.js';
import { createHash } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import type Database from 'better-sqlite3';
import { normalizePhoneE164 } from '../domain/validation.js';
import { ClinicLoopError } from '../domain/errors.js';
import type { SchedulingService } from '../domain/scheduling.js';
import { expireWaitlistOffers, parseOfferReply, passWaitlistOffer } from '../domain/waitlist.js';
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

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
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

function matchingOffers(
  database: Database.Database,
  from: string,
  hash: string,
  statuses: readonly string[],
): MatchingOffer[] {
  const placeholders = statuses.map(() => '?').join(',');
  return database
    .prepare(
      `
    SELECT o.id, o.status, o.expires_at_utc
    FROM waitlist_offers AS o
    JOIN waitlist AS w ON w.id = o.waitlist_id
    WHERE w.patient_phone_e164 = ? AND o.claim_code_hash = ?
      AND o.status IN (${placeholders})
    ORDER BY o.created_at_utc ASC, o.id ASC
  `,
    )
    .all(from, hash, ...statuses) as MatchingOffer[];
}

export function registerSmsWebhooks(app: Express, dependencies: SmsWebhookDependencies): void {
  const maxSms = demoLimits().sms;
  function notify(response: Response, message: string) {
    // In a hosted voice-only rehearsal, even TwiML replies would cost real SMS.
    if (dependencies.outboxDispatcher.mode === 'mock' && process.env.NODE_ENV === 'production') {
      reply(response);
      return;
    }
    if (
      dependencies.outboxDispatcher.mode === 'twilio' &&
      !reserveSms(dependencies.database, new Date(), maxSms)
    ) {
      reply(response);
      return;
    }
    reply(response, message);
  }
  app.post('/sms/status', (request, response) => {
    const publicUrl = publicHttpUrl(publicBaseUrl(), request.originalUrl);
    if (
      !validateTwilioSignature({ publicUrl, signature: signatureHeader(request), params: request.body ?? {} })
    ) {
      response.sendStatus(403);
      return;
    }
    const sid = bodyValue(request, 'MessageSid') ?? '';
    const status = bodyValue(request, 'MessageStatus') ?? '';
    if (/^(SM|MM)[0-9a-f]{32}$/i.test(sid) && ['delivered', 'failed', 'undelivered'].includes(status)) {
      // Keep terminal receipts even when they race the messages.create response.
      dependencies.database
        .prepare(`INSERT OR IGNORE INTO sms_receipts VALUES (?, ?, ?)`)
        .run(sid, status, new Date().toISOString());
    }
    response.status(204).end();
  });

  app.post('/sms/inbound', async (request: Request, response: Response) => {
    let requestUrl: string;
    try {
      requestUrl = publicHttpUrl(publicBaseUrl(), request.originalUrl);
    } catch {
      response.status(500).type('text/plain').send('SMS webhook configuration error.');
      return;
    }
    const body =
      typeof request.body === 'object' && request.body !== null
        ? (request.body as Record<string, unknown>)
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
    try {
      from = normalizePhoneE164(bodyValue(request, 'From'));
    } catch {
      console.warn('Rejected inbound SMS with invalid sender format.');
      invalidReply(response);
      return;
    }
    const text = bodyValue(request, 'Body') ?? '';
    const parsed = parseOfferReply(text);
    if (!parsed) {
      invalidReply(response);
      return;
    }
    const { command, code } = parsed;
    const hash = claimHash(code);
    const now = new Date();
    const live = matchingOffers(dependencies.database, from, hash, ['queued', 'sent']);

    if (live.length > 1) {
      console.warn(`Rejected ambiguous waitlist claim from=${maskPhone(from)}.`);
      invalidReply(response);
      return;
    }

    if (live.length === 0) {
      // No queued/sent offer matches this sender and code. If a prior cleanup or a
      // concurrent mutation already marked it expired, tell the sender plainly
      // instead of replying with silence; expiry cleanup itself needs no repeat.
      const alreadyExpired = matchingOffers(dependencies.database, from, hash, ['expired']);
      if (alreadyExpired.length > 0) {
        notify(
          response,
          'That waitlist offer has expired. A new offer may arrive if another matching slot becomes available.',
        );
        return;
      }
      const alreadyAccepted = matchingOffers(dependencies.database, from, hash, ['accepted']);
      if (alreadyAccepted.length > 0) {
        notify(response, 'That waitlist offer has already been used. No further changes made.');
        return;
      }
      console.info(`Rejected invalid waitlist claim from=${maskPhone(from)}.`);
      invalidReply(response);
      return;
    }

    const offer = live[0]!;
    if (Date.parse(offer.expires_at_utc) <= now.getTime()) {
      try {
        const cleanup = expireWaitlistOffers(dependencies.database, now);
        await dependencies.outboxDispatcher.flushSimulation();
        console.info(
          `Expired waitlist offer cleaned id=${offer.id} replacements=${cleanup.replacementOffers.length}.`,
        );
      } catch (error) {
        const detail =
          error instanceof Error ? error.message.replace(/[\r\n]/g, ' ').slice(0, 180) : 'unknown error';
        console.warn(`Waitlist expiry cleanup failed offer=${offer.id} reason=${detail}.`);
      }
      notify(
        response,
        'That waitlist offer has expired. A new offer may arrive if another matching slot becomes available.',
      );
      return;
    }

    try {
      if (command === 'PASS') {
        passWaitlistOffer(dependencies.database, {
          offerId: offer.id,
          claimCode: code,
          callerPhone: from,
          now,
        });
        await dependencies.outboxDispatcher.flushSimulation();
        notify(response, 'Opening skipped. You remain on the waitlist for other matching times.');
        return;
      }
      const confirmation = dependencies.database
        .transaction(() => {
          const accepted = dependencies.scheduling.acceptWaitlistOffer(
            { offerId: offer.id, claimCode: code, command },
            from,
          );
          const messageSid = bodyValue(request, 'MessageSid');
          const idempotencyKey =
            messageSid && /^[A-Za-z0-9:_-]{1,100}$/.test(messageSid)
              ? `sms-claim:${messageSid}`
              : `sms-claim:${accepted.offerId}`;
          return dependencies.scheduling.sendConfirmation(
            {
              appointmentId: accepted.appointmentId,
              event: 'waitlist_accepted',
              idempotencyKey,
            },
            from,
          );
        })
        .immediate();
      const dispatch = await dependencies.outboxDispatcher.flushSimulation();
      if (dispatch?.failedIds.includes(confirmation.outboxId)) {
        notify(
          response,
          'Your earlier appointment slot is confirmed. We could not send the separate confirmation text, so please save this message and contact clinic staff if needed.',
        );
        return;
      }
      reply(response);
    } catch (error) {
      if (
        error instanceof ClinicLoopError &&
        ['OFFER_INVALID', 'OFFER_EXPIRED', 'OFFER_NOT_FOUND', 'SLOT_UNAVAILABLE'].includes(error.code)
      ) {
        notify(
          response,
          'No change made. Check the exact reply in the offer or call the clinic if your schedule changed.',
        );
        return;
      }
      console.warn(`Waitlist claim processing failed offer=${offer.id}.`);
      notify(response, 'We could not process that offer right now. Please contact clinic staff.');
    }
  });
}
