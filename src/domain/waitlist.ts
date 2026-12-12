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
  weekday: 'short',
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h12',
});

function formatClinicTime(timestamp: string): string {
  return clinicOfferFormatter.format(new Date(timestamp));
}

function createClaimCode(): string {
  return randomBytes(4).toString('hex').toUpperCase();
}

interface ExistingVisit {
  appointment_id: string;
  original_slot_id: string;
  original_start_utc: string;
}

// null: a new booking; one later visit: an explicit move; false: unsafe or ambiguous.
function bookingPlan(
  db: Database.Database,
  phone: string,
  slot: SlotForOffer,
  now: Date,
): ExistingVisit | null | false {
  const visits = db
    .prepare(
      `
    SELECT a.id AS appointment_id, s.id AS original_slot_id, s.starts_at_utc AS original_start_utc,
           a.appointment_type
    FROM appointments a JOIN slots s ON s.id=a.slot_id
    WHERE a.patient_phone_e164=? AND a.status='booked' AND s.ends_at_utc>?
      AND (a.appointment_type=? OR (s.starts_at_utc < ? AND s.ends_at_utc > ?))
    LIMIT 2`,
    )
    .all(phone, now.toISOString(), slot.appointment_type, slot.ends_at_utc, slot.starts_at_utc) as Array<
    ExistingVisit & { appointment_type: string }
  >;
  if (!visits.length) return null;
  const visit = visits[0]!;
  if (
    visits.length > 1 ||
    visit.appointment_type !== slot.appointment_type ||
    visit.original_start_utc <= slot.starts_at_utc
  )
    return false;
  return visit;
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
  const eligible = database
    .prepare(
      `
    SELECT id, patient_phone_e164, appointment_type, window_start_utc, window_end_utc, status
    FROM waitlist
    WHERE appointment_type = ?
      AND status = 'waiting'
      AND sms_consent = 1
      AND window_start_utc <= ?
      AND window_end_utc >= ?
      AND NOT EXISTS (SELECT 1 FROM appointments a WHERE a.slot_id = ?
        AND a.status = 'cancelled' AND a.patient_phone_e164 = waitlist.patient_phone_e164)
      AND NOT EXISTS (SELECT 1 FROM waitlist w WHERE w.patient_phone_e164=waitlist.patient_phone_e164 AND w.status='offered')
      AND NOT EXISTS (SELECT 1 FROM waitlist_offers o JOIN waitlist w ON w.id=o.waitlist_id
        WHERE o.slot_id=? AND o.status='declined' AND w.patient_phone_e164=waitlist.patient_phone_e164)
    ORDER BY created_at_utc ASC, id ASC
  `,
    )
    .iterate(
      slot.appointment_type,
      slot.starts_at_utc,
      slot.ends_at_utc,
      slot.id,
      slot.id,
    ) as IterableIterator<EligibleWaitlistEntry>;
  let candidate: EligibleWaitlistEntry | undefined;
  let move: ExistingVisit | null = null;
  for (const entry of eligible) {
    const plan = bookingPlan(database, entry.patient_phone_e164, slot, now);
    if (plan === false) continue;
    candidate = entry;
    move = plan;
    break;
  }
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
  const updatedSlot = database
    .prepare("UPDATE slots SET status = 'held' WHERE id = ? AND status = 'available'")
    .run(slot.id);
  if (updatedSlot.changes !== 1) {
    throw new ClinicLoopError(
      'SLOT_UNAVAILABLE',
      'The cancelled slot is no longer available for a waitlist offer.',
    );
  }

  database
    .prepare(
      `
    INSERT INTO waitlist_offers (
      id, waitlist_id, slot_id, claim_code_hash, status, expires_at_utc, created_at_utc
    ) VALUES (?, ?, ?, ?, 'queued', ?, ?)
  `,
    )
    .run(offerId, candidate.id, slot.id, claimCodeHash, expiresAtUtc, nowIso);
  const updatedWaitlist = database
    .prepare("UPDATE waitlist SET status = 'offered' WHERE id = ? AND status = 'waiting'")
    .run(candidate.id);
  if (updatedWaitlist.changes !== 1) {
    throw new ClinicLoopError('WAITLIST_NOT_FOUND', 'The selected waitlist entry is no longer eligible.');
  }

  if (move)
    database
      .prepare(
        `INSERT INTO waitlist_moves (offer_id,appointment_id,original_slot_id,original_start_utc)
    VALUES (?,?,?,?)`,
      )
      .run(offerId, move.appointment_id, move.original_slot_id, move.original_start_utc);
  const action = move ? `Move from ${formatClinicTime(move.original_start_utc)} to` : 'Opening:';
  const body = `${CLINIC_NAME}: ${candidate.appointment_type.replaceAll('_', ' ')}. ${action} ${formatClinicTime(slot.starts_at_utc)} (${CLINIC_TIMEZONE}). Reply ${move ? 'MOVE' : 'YES'} ${claimCode} before ${formatClinicTime(expiresAtUtc)} or PASS ${claimCode} to skip.`;
  database
    .prepare(
      `
    INSERT INTO sms_outbox (
      id, idempotency_key, to_phone_e164, message_type, body, status, attempt_count, created_at_utc
    ) VALUES (?, ?, ?, 'waitlist_offer', ?, 'queued', 0, ?)
  `,
    )
    .run(outboxId, `waitlist-offer:${offerId}`, candidate.patient_phone_e164, body, nowIso);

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
    const expired = database
      .prepare(
        `
      SELECT o.id, o.waitlist_id, o.slot_id,
             s.appointment_type, s.starts_at_utc, s.ends_at_utc
      FROM waitlist_offers AS o
      JOIN slots AS s ON s.id = o.slot_id
      WHERE o.status IN ('queued', 'sent') AND o.expires_at_utc <= ?
      ORDER BY o.expires_at_utc ASC, o.id ASC
    `,
      )
      .all(now.toISOString()) as Array<{
      id: string;
      waitlist_id: string;
      slot_id: string;
      appointment_type: string;
      starts_at_utc: string;
      ends_at_utc: string;
    }>;
    const replacementOffers: WaitlistOfferSummary[] = [];
    for (const offer of expired) {
      const updated = database
        .prepare(
          "UPDATE waitlist_offers SET status = 'expired', responded_at_utc = ? WHERE id = ? AND status IN ('queued', 'sent')",
        )
        .run(now.toISOString(), offer.id);
      if (updated.changes !== 1) continue;
      database
        .prepare("UPDATE waitlist SET status = 'expired' WHERE id = ? AND status = 'offered'")
        .run(offer.waitlist_id);
      database
        .prepare("UPDATE sms_outbox SET status = 'failed' WHERE idempotency_key = ? AND status = 'queued'")
        .run(`waitlist-offer:${offer.id}`);
      const released = database
        .prepare("UPDATE slots SET status = 'available' WHERE id = ? AND status = 'held'")
        .run(offer.slot_id);
      if (released.changes === 1 && Date.parse(offer.starts_at_utc) > now.getTime()) {
        const replacement = createNextWaitlistOffer(database, { ...offer, id: offer.slot_id }, now);
        if (replacement) replacementOffers.push(replacement);
      }
    }
    return { expiredOfferIds: expired.map((offer) => offer.id), replacementOffers };
  });
  return tx.immediate();
}

export function parseOfferReply(text: string) {
  const match = /^(YES|MOVE|PASS)\s+([A-F0-9]{8})$/.exec(text.trim().toUpperCase());
  if (!match) return null;
  return { command: match[1] as 'YES' | 'MOVE' | 'PASS', code: match[2]! };
}

export interface AcceptWaitlistOfferInput {
  offerId: string;
  claimCode: string;
  callerPhone: unknown;
  command?: 'YES' | 'MOVE';
  now?: Date;
}

function verifiedOffer(database: Database.Database, input: AcceptWaitlistOfferInput, now: Date) {
  const callerPhone = normalizePhoneE164(input.callerPhone);
  if (typeof input.offerId !== 'string' || !input.offerId.trim()) {
    throw new ClinicLoopError('OFFER_NOT_FOUND', 'A valid waitlist offer is required.');
  }
  if (typeof input.claimCode !== 'string' || !/^[A-F0-9]{8}$/.test(input.claimCode.trim().toUpperCase())) {
    throw new ClinicLoopError('OFFER_INVALID', 'The waitlist claim code is invalid.');
  }

  if (Number.isNaN(now.getTime())) throw new Error('Clock returned an invalid date.');
  const codeHash = hashClaimCode(input.claimCode.trim().toUpperCase());

  const offer = database
    .prepare(
      `
      SELECT o.id, o.waitlist_id, o.slot_id, o.claim_code_hash, o.status, o.expires_at_utc,
             w.patient_phone_e164, w.appointment_type, s.starts_at_utc, s.ends_at_utc, s.status AS slot_status, w.sms_consent, w.status AS entry_status
      FROM waitlist_offers AS o
      JOIN waitlist AS w ON w.id = o.waitlist_id
      JOIN slots AS s ON s.id = o.slot_id
      WHERE o.id = ?
    `,
    )
    .get(input.offerId.trim()) as
    | {
        id: string;
        waitlist_id: string;
        slot_id: string;
        claim_code_hash: string;
        status: string;
        expires_at_utc: string;
        patient_phone_e164: string;
        appointment_type: string;
        starts_at_utc: string;
        ends_at_utc: string;
        slot_status: string;
        sms_consent: number;
        entry_status: string;
      }
    | undefined;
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

  if (!offer.sms_consent || offer.entry_status !== 'offered')
    throw new ClinicLoopError('OFFER_INVALID', 'This request is no longer active.');
  return offer;
}

export function passWaitlistOffer(database: Database.Database, input: AcceptWaitlistOfferInput) {
  const now = input.now ?? new Date();
  return database
    .transaction(() => {
      const offer = verifiedOffer(database, input, now);
      return releaseOffer(
        database,
        { offerId: offer.id, slotId: offer.slot_id, waitlistId: offer.waitlist_id },
        'waiting',
        now,
      );
    })
    .immediate();
}

export function acceptWaitlistOffer(
  database: Database.Database,
  input: AcceptWaitlistOfferInput,
): AcceptedOffer {
  const now = input.now ?? new Date();
  const tx = database.transaction(() => {
    const offer = verifiedOffer(database, input, now);
    const callerPhone = offer.patient_phone_e164;
    const move = database.prepare('SELECT * FROM waitlist_moves WHERE offer_id=?').get(offer.id) as
      ExistingVisit | undefined;
    if ((input.command ?? 'YES') !== (move ? 'MOVE' : 'YES'))
      throw new ClinicLoopError('OFFER_INVALID', 'Use the exact reply printed in the offer.');
    const plan = bookingPlan(database, callerPhone, { ...offer, id: offer.slot_id }, now);
    if (
      plan === false ||
      plan?.appointment_id !== move?.appointment_id ||
      plan?.original_slot_id !== move?.original_slot_id ||
      plan?.original_start_utc !== move?.original_start_utc
    ) {
      throw new ClinicLoopError('SLOT_UNAVAILABLE', 'Your schedule has changed. No appointment was changed.');
    }
    const appointmentId = move?.appointment_id ?? randomUUID();
    const nowIso = now.toISOString();
    if (move) {
      const released = database
        .prepare(
          "UPDATE slots SET status='available' WHERE id=? AND status='booked' RETURNING id,appointment_type,starts_at_utc,ends_at_utc",
        )
        .get(move.original_slot_id) as SlotForOffer | undefined;
      if (!released) throw new ClinicLoopError('SLOT_UNAVAILABLE', 'The original appointment changed.');
      database
        .prepare('UPDATE appointments SET slot_id=?,updated_at_utc=? WHERE id=?')
        .run(offer.slot_id, nowIso, appointmentId);
      createNextWaitlistOffer(database, released, now);
    } else {
      database
        .prepare(
          `INSERT INTO appointments (id,slot_id,patient_phone_e164,appointment_type,status,created_at_utc,updated_at_utc)
        VALUES (?,?,?,?,'booked',?,?)`,
        )
        .run(appointmentId, offer.slot_id, callerPhone, offer.appointment_type, nowIso, nowIso);
    }
    database
      .prepare("UPDATE slots SET status = 'booked' WHERE id = ? AND status = 'held'")
      .run(offer.slot_id);
    database
      .prepare("UPDATE waitlist_offers SET status = 'accepted', responded_at_utc = ? WHERE id = ?")
      .run(nowIso, offer.id);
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

function releaseOffer(
  database: Database.Database,
  offer: { offerId: string; slotId: string; waitlistId: string },
  status: 'waiting' | 'withdrawn',
  now: Date,
) {
  database
    .prepare("UPDATE waitlist_offers SET status='declined', responded_at_utc=? WHERE id=?")
    .run(now.toISOString(), offer.offerId);
  database.prepare('UPDATE waitlist SET status=? WHERE id=?').run(status, offer.waitlistId);
  database
    .prepare(
      "UPDATE sms_outbox SET status='failed' WHERE idempotency_key=? AND status='queued' AND provider_message_sid IS NULL",
    )
    .run(`waitlist-offer:${offer.offerId}`);
  const slot = database
    .prepare(
      "UPDATE slots SET status='available' WHERE id=? AND status='held' RETURNING id,appointment_type,starts_at_utc,ends_at_utc",
    )
    .get(offer.slotId) as SlotForOffer | undefined;
  if (!slot) throw new ClinicLoopError('SLOT_UNAVAILABLE', 'The hold has changed.');
  return createNextWaitlistOffer(database, slot, now);
}

// The read-back binds the caller to the request and the specific hold they heard about.
export function currentRequests(db: Database.Database, phone: string, now: Date) {
  return db
    .prepare(
      `SELECT w.id AS waitlistId,w.appointment_type AS type,o.id AS offerId,o.slot_id AS slotId,o.expires_at_utc AS expires
 FROM waitlist w LEFT JOIN waitlist_offers o ON o.waitlist_id=w.id AND o.status IN ('queued','sent')
 WHERE w.patient_phone_e164=? AND w.status IN ('waiting','offered') AND w.window_end_utc>? ORDER BY o.expires_at_utc DESC,w.id LIMIT 2`,
    )
    .all(phone, now.toISOString()) as {
    waitlistId: string;
    type: string;
    offerId: string | null;
    slotId: string | null;
    expires: string | null;
  }[];
}

export function withdrawRequest(
  db: Database.Database,
  phone: string,
  expected: { waitlistId: string; offerId: string | null },
  now: Date,
) {
  return db
    .transaction(() => {
      const requests = currentRequests(db, phone, now);
      const request = requests[0];
      if (
        requests.length !== 1 ||
        !request ||
        request.waitlistId !== expected.waitlistId ||
        request.offerId !== expected.offerId ||
        (request.expires && Date.parse(request.expires) <= now.getTime())
      )
        return false;
      if (request.offerId && request.slotId) {
        releaseOffer(
          db,
          { waitlistId: request.waitlistId, offerId: request.offerId, slotId: request.slotId },
          'withdrawn',
          now,
        );
      } else {
        db.prepare("UPDATE waitlist SET status='withdrawn' WHERE id=?").run(request.waitlistId);
      }
      return true;
    })
    .immediate();
}
