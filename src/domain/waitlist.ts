import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type Database from 'better-sqlite3';
import { CLINIC_NAME, CLINIC_TIMEZONE } from '../config.js';
import { ClinicLoopError } from './errors.js';
import { normalizePhoneE164 } from './validation.js';

export interface SlotForOffer {
  id: string;
  appointment_type: string;
  starts_at_utc: string;
  ends_at_utc: string;
}

export interface WaitlistOfferSummary {
  offerId: string;
  waitlistEntryId: string;
  slotId: string;
  status: string;
  expiresAtUtc: string;
  outboxId: string;
}

export interface AcceptedOffer {
  offerId: string;
  appointmentId: string;
  slotId: string;
  startsAtUtc: string;
  appointmentType: string;
  status: 'accepted';
}

interface EligibleWaitlistEntry {
  id: string;
  patient_phone_e164: string;
  appointment_type: string;
  window_start_utc: string;
  window_end_utc: string;
  status: string;
}

function hashClaimCode(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}

// Constructed once per process; Intl.DateTimeFormat instances are expensive to build.
const clinicOfferFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: CLINIC_TIMEZONE,
  weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit',
  hourCycle: 'h12',
});

function formatClinicTime(timestamp: string): string {
  return clinicOfferFormatter.format(new Date(timestamp));
}

function createClaimCode(): string {
  return randomBytes(4).toString('hex').toUpperCase();
}

/**
 * Called only inside an existing SQLite transaction. It either holds the slot
 * and queues one consented waitlist offer, or leaves the slot available.
 */
export function createNextWaitlistOffer(
  database: Database.Database,
  slot: SlotForOffer,
  now: Date,
  offerTtlMs = 15 * 60_000,
): WaitlistOfferSummary | null {
  if (Date.parse(slot.starts_at_utc) <= now.getTime()) return null;
  const candidate = database.prepare(`
    SELECT id, patient_phone_e164, appointment_type, window_start_utc, window_end_utc, status
    FROM waitlist
    WHERE appointment_type = ?
      AND status = 'waiting'
      AND sms_consent = 1
      AND window_start_utc <= ?
      AND window_end_utc >= ?
      AND NOT EXISTS (SELECT 1 FROM appointments a WHERE a.slot_id = ?
        AND a.status = 'cancelled' AND a.patient_phone_e164 = waitlist.patient_phone_e164)
    ORDER BY created_at_utc ASC, id ASC
    LIMIT 1
  `).get(slot.appointment_type, slot.starts_at_utc, slot.ends_at_utc, slot.id) as EligibleWaitlistEntry | undefined;
  if (!candidate) return null;

  const nowIso = now.toISOString();
  const idealExpiryMs = now.getTime() + offerTtlMs;
  const slotStartMs = Date.parse(slot.starts_at_utc);
  const expiresAtUtc = new Date(Math.min(idealExpiryMs, slotStartMs)).toISOString();
  if (Date.parse(expiresAtUtc) <= now.getTime()) return null;

  const offerId = randomUUID();
  const outboxId = randomUUID();
  const claimCode = createClaimCode();
  const claimCodeHash = hashClaimCode(claimCode);
  const updatedSlot = database.prepare("UPDATE slots SET status = 'held' WHERE id = ? AND status = 'available'").run(slot.id);
  if (updatedSlot.changes !== 1) {
    throw new ClinicLoopError('SLOT_UNAVAILABLE', 'The cancelled slot is no longer available for a waitlist offer.');
  }

  database.prepare(`
    INSERT INTO waitlist_offers (
      id, waitlist_id, slot_id, claim_code_hash, status, expires_at_utc, created_at_utc
    ) VALUES (?, ?, ?, ?, 'queued', ?, ?)
  `).run(offerId, candidate.id, slot.id, claimCodeHash, expiresAtUtc, nowIso);
  const updatedWaitlist = database.prepare("UPDATE waitlist SET status = 'offered' WHERE id = ? AND status = 'waiting'").run(candidate.id);
  if (updatedWaitlist.changes !== 1) {
    throw new ClinicLoopError('WAITLIST_NOT_FOUND', 'The selected waitlist entry is no longer eligible.');
  }

  const body = `${CLINIC_NAME}: an earlier ${candidate.appointment_type.replaceAll('_', ' ')} slot is available for ${formatClinicTime(slot.starts_at_utc)} (${CLINIC_TIMEZONE}). Reply YES ${claimCode} before ${formatClinicTime(expiresAtUtc)} to accept.`;
  database.prepare(`
    INSERT INTO sms_outbox (
      id, idempotency_key, to_phone_e164, message_type, body, status, attempt_count, created_at_utc
    ) VALUES (?, ?, ?, 'waitlist_offer', ?, 'queued', 0, ?)
  `).run(outboxId, `waitlist-offer:${offerId}`, candidate.patient_phone_e164, body, nowIso);

  return {
    offerId,
    waitlistEntryId: candidate.id,
    slotId: slot.id,
    status: 'queued',
    expiresAtUtc,
    outboxId,
  };
}

export interface ExpireOffersResult {
  expiredOfferIds: string[];
  replacementOffers: WaitlistOfferSummary[];
}

/** Expire stale offers, release held slots, and queue the next eligible caller. */
export function expireWaitlistOffers(database: Database.Database, now = new Date()): ExpireOffersResult {
  const tx = database.transaction(() => {
    const expired = database.prepare(`
      SELECT o.id, o.waitlist_id, o.slot_id,
             s.appointment_type, s.starts_at_utc, s.ends_at_utc
      FROM waitlist_offers AS o
      JOIN slots AS s ON s.id = o.slot_id
      WHERE o.status IN ('queued', 'sent') AND o.expires_at_utc <= ?
      ORDER BY o.expires_at_utc ASC, o.id ASC
    `).all(now.toISOString()) as Array<{
      id: string; waitlist_id: string; slot_id: string; appointment_type: string;
      starts_at_utc: string; ends_at_utc: string;
    }>;
    const replacementOffers: WaitlistOfferSummary[] = [];
    for (const offer of expired) {
      const updated = database.prepare("UPDATE waitlist_offers SET status = 'expired', responded_at_utc = ? WHERE id = ? AND status IN ('queued', 'sent')").run(now.toISOString(), offer.id);
      if (updated.changes !== 1) continue;
      database.prepare("UPDATE waitlist SET status = 'expired' WHERE id = ? AND status = 'offered'").run(offer.waitlist_id);
      database.prepare("UPDATE sms_outbox SET status = 'failed' WHERE idempotency_key = ? AND status = 'queued'").run(`waitlist-offer:${offer.id}`);
      const released = database.prepare("UPDATE slots SET status = 'available' WHERE id = ? AND status = 'held'").run(offer.slot_id);
      if (released.changes === 1 && Date.parse(offer.starts_at_utc) > now.getTime()) {
        const replacement = createNextWaitlistOffer(database, { ...offer, id: offer.slot_id }, now);
        if (replacement) replacementOffers.push(replacement);
      }
    }
    return { expiredOfferIds: expired.map((offer) => offer.id), replacementOffers };
  });
  return tx.immediate();
}

export interface AcceptWaitlistOfferInput {
  offerId: string;
  claimCode: string;
  callerPhone: unknown;
  now?: Date;
}

export function acceptWaitlistOffer(
  database: Database.Database,
  input: AcceptWaitlistOfferInput,
): AcceptedOffer {
  const callerPhone = normalizePhoneE164(input.callerPhone);
  if (typeof input.offerId !== 'string' || !input.offerId.trim()) {
    throw new ClinicLoopError('OFFER_NOT_FOUND', 'A valid waitlist offer is required.');
  }
  if (typeof input.claimCode !== 'string' || !/^[A-F0-9]{8}$/.test(input.claimCode.trim().toUpperCase())) {
    throw new ClinicLoopError('OFFER_INVALID', 'The waitlist claim code is invalid.');
  }
  const now = input.now ?? new Date();
  if (Number.isNaN(now.getTime())) throw new Error('Clock returned an invalid date.');
  const codeHash = hashClaimCode(input.claimCode.trim().toUpperCase());

  const tx = database.transaction(() => {
    const offer = database.prepare(`
      SELECT o.id, o.waitlist_id, o.slot_id, o.claim_code_hash, o.status, o.expires_at_utc,
             w.patient_phone_e164, w.appointment_type, s.starts_at_utc, s.status AS slot_status
      FROM waitlist_offers AS o
      JOIN waitlist AS w ON w.id = o.waitlist_id
      JOIN slots AS s ON s.id = o.slot_id
      WHERE o.id = ?
    `).get(input.offerId.trim()) as {
      id: string; waitlist_id: string; slot_id: string; claim_code_hash: string;
      status: string; expires_at_utc: string; patient_phone_e164: string;
      appointment_type: string; starts_at_utc: string; slot_status: string;
    } | undefined;
    if (!offer) throw new ClinicLoopError('OFFER_NOT_FOUND', 'Waitlist offer was not found.');
    if (offer.patient_phone_e164 !== callerPhone) {
      throw new ClinicLoopError('OFFER_INVALID', 'This offer does not belong to the sending phone number.');
    }
    const actualHash = Buffer.from(offer.claim_code_hash, 'hex');
    const suppliedHash = Buffer.from(codeHash, 'hex');
    if (actualHash.length !== suppliedHash.length || !timingSafeEqual(actualHash, suppliedHash)) {
      throw new ClinicLoopError('OFFER_INVALID', 'The waitlist claim code is incorrect.');
    }
    if (offer.status === 'expired' || Date.parse(offer.expires_at_utc) <= now.getTime()) {
      throw new ClinicLoopError('OFFER_EXPIRED', 'This waitlist offer has expired.');
    }
    if (offer.status !== 'queued' && offer.status !== 'sent') {
      throw new ClinicLoopError('OFFER_INVALID', 'This waitlist offer is no longer active.');
    }
    if (Date.parse(offer.starts_at_utc) <= now.getTime() || offer.slot_status !== 'held') {
      throw new ClinicLoopError('SLOT_UNAVAILABLE', 'The offered appointment is no longer available.');
    }

    const appointmentId = randomUUID();
    const nowIso = now.toISOString();
    database.prepare(`
      INSERT INTO appointments (
        id, slot_id, patient_phone_e164, appointment_type, status, created_at_utc, updated_at_utc
      ) VALUES (?, ?, ?, ?, 'booked', ?, ?)
    `).run(appointmentId, offer.slot_id, callerPhone, offer.appointment_type, nowIso, nowIso);
    database.prepare("UPDATE slots SET status = 'booked' WHERE id = ? AND status = 'held'").run(offer.slot_id);
    database.prepare("UPDATE waitlist_offers SET status = 'accepted', responded_at_utc = ? WHERE id = ?").run(nowIso, offer.id);
    database.prepare("UPDATE waitlist SET status = 'booked' WHERE id = ?").run(offer.waitlist_id);

    return {
      offerId: offer.id,
      appointmentId,
      slotId: offer.slot_id,
      startsAtUtc: offer.starts_at_utc,
      appointmentType: offer.appointment_type,
      status: 'accepted' as const,
    };
  });
  return tx.immediate();
}
