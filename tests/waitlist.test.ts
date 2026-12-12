import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/connection.js';
import { ClinicLoopError } from '../src/domain/errors.js';
import { SchedulingService } from '../src/domain/scheduling.js';
import { acceptWaitlistOffer, expireWaitlistOffers } from '../src/domain/waitlist.js';

const NOW = new Date('2026-12-10T12:00:00.000Z');
const OWNER = '+15005550006';
const FIRST = '+15005550007';
const SECOND = '+15005550008';

function fixture() {
  const database = openDatabase({ databasePath: ':memory:' });
  const service = new SchedulingService(database, { clock: { now: () => new Date(NOW) } });
  return { database, service };
}

function addSlotAndAppointment(database: ReturnType<typeof openDatabase>, type = 'general_consultation') {
  const slotId = 'cancel-slot';
  const appointmentId = 'cancel-appointment';
  database.prepare(`
    INSERT INTO slots (id, appointment_type, starts_at_utc, ends_at_utc, status, created_at_utc)
    VALUES (?, ?, '2026-12-11T04:00:00.000Z', '2026-12-11T04:30:00.000Z', 'booked', ?)
  `).run(slotId, type, NOW.toISOString());
  database.prepare(`
    INSERT INTO appointments (id, slot_id, patient_phone_e164, appointment_type, status, created_at_utc, updated_at_utc)
    VALUES (?, ?, ?, ?, 'booked', ?, ?)
  `).run(appointmentId, slotId, OWNER, type, NOW.toISOString(), NOW.toISOString());
  return { slotId, appointmentId };
}

function addWaitlist(
  database: ReturnType<typeof openDatabase>,
  id: string,
  options: { phone?: string; type?: string; start?: string; end?: string; consent?: number; created?: string } = {},
) {
  database.prepare(`
    INSERT INTO waitlist (id, patient_phone_e164, appointment_type, window_start_utc, window_end_utc, sms_consent, status, created_at_utc)
    VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?)
  `).run(
    id,
    options.phone ?? FIRST,
    options.type ?? 'general_consultation',
    options.start ?? '2026-12-11T00:00:00.000Z',
    options.end ?? '2026-12-12T00:00:00.000Z',
    options.consent ?? 1,
    options.created ?? '2026-12-09T00:00:00.000Z',
  );
}

function challenge(service: SchedulingService, appointmentId: string) {
  return service.issueConfirmation(OWNER, 'cancel', { appointmentId }, { now: NOW });
}

function expectCode(action: () => unknown, code: string): void {
  try {
    action();
    throw new Error(`Expected ClinicLoopError(${code})`);
  } catch (error) {
    expect(error).toBeInstanceOf(ClinicLoopError);
    expect(error).toMatchObject({ code });
  }
}

function getClaimCode(database: ReturnType<typeof openDatabase>, offerId: string): string {
  const row = database.prepare(`
    SELECT m.body FROM sms_outbox AS m WHERE m.idempotency_key = ?
  `).get(`waitlist-offer:${offerId}`) as { body: string } | undefined;
  if (!row) throw new Error('Queued waitlist-offer message is missing.');
  const match = /Reply YES ([A-F0-9]{8})/.exec(row.body);
  if (!match?.[1]) throw new Error('Queued offer message does not contain a valid claim code.');
  return match[1];
}

describe('cancellation-to-waitlist transaction', () => {
  it('cancels atomically, selects the oldest eligible consenting entry, hashes a one-time code, and holds the slot', () => {
    const { database, service } = fixture();
    try {
      const { slotId, appointmentId } = addSlotAndAppointment(database);
      addWaitlist(database, 'eligible-oldest', { phone: FIRST, created: '2026-12-08T00:00:00.000Z' });
      addWaitlist(database, 'eligible-next', { phone: SECOND, created: '2026-12-09T00:00:00.000Z' });
      addWaitlist(database, 'nonconsenting', { phone: '+12125550100', consent: 0, created: '2026-12-07T00:00:00.000Z' });
      const confirmationId = challenge(service, appointmentId);
      const result = service.cancelAppointment({ appointmentId, confirmed: true, confirmationId }, OWNER);
      const offer = result.waitlistOffer;
      expect(result).toMatchObject({ slotId, status: 'cancelled', alreadyCancelled: false, waitlistOffer: { status: 'queued' } });
      expect(offer?.waitlistEntryId).toBe('eligible-oldest');
      expect(database.prepare('SELECT status FROM appointments WHERE id = ?').get(appointmentId)).toEqual({ status: 'cancelled' });
      expect(database.prepare('SELECT status FROM slots WHERE id = ?').get(slotId)).toEqual({ status: 'held' });
      expect(database.prepare("SELECT status FROM waitlist WHERE id = 'eligible-oldest'").get()).toEqual({ status: 'offered' });
      expect(database.prepare("SELECT status FROM waitlist WHERE id = 'eligible-next'").get()).toEqual({ status: 'waiting' });
      expect(database.prepare('SELECT COUNT(*) AS count FROM waitlist_offers WHERE slot_id = ? AND status IN (\'queued\', \'sent\')').get(slotId)).toEqual({ count: 1 });

      const claimCode = getClaimCode(database, offer!.offerId);
      const hashRow = database.prepare('SELECT claim_code_hash FROM waitlist_offers WHERE id = ?').get(offer!.offerId) as { claim_code_hash: string };
      expect(hashRow.claim_code_hash).toBe(createHash('sha256').update(claimCode).digest('hex'));
      expect(hashRow.claim_code_hash).not.toBe(claimCode);
    } finally {
      database.close();
    }
  });

  it('is idempotent on cancellation retries, including after the challenge was consumed', () => {
    const { database, service } = fixture();
    try {
      const { slotId, appointmentId } = addSlotAndAppointment(database);
      addWaitlist(database, 'wait-one');
      const confirmationId = challenge(service, appointmentId);
      const first = service.cancelAppointment({ appointmentId, confirmed: true, confirmationId }, OWNER);
      const retry = service.cancelAppointment({ appointmentId, confirmed: true, confirmationId }, OWNER);
      expect(first.waitlistOffer?.offerId).toBe(retry.waitlistOffer?.offerId);
      expect(retry.alreadyCancelled).toBe(true);
      expect(database.prepare('SELECT COUNT(*) AS count FROM waitlist_offers WHERE slot_id = ?').get(slotId)).toEqual({ count: 1 });
      expect(database.prepare('SELECT COUNT(*) AS count FROM sms_outbox WHERE message_type = \'waitlist_offer\'').get()).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });

  it('releases a cancelled slot when the waitlist is empty or all entries are ineligible', () => {
    for (const kind of ['empty', 'ineligible']) {
      const { database, service } = fixture();
      try {
        const { slotId, appointmentId } = addSlotAndAppointment(database);
        if (kind === 'ineligible') {
          addWaitlist(database, 'wrong-type', { type: 'follow_up' });
          addWaitlist(database, 'no-sms-consent', { phone: '+12125550101', consent: 0, created: '2026-12-08T00:00:00.000Z' });
          addWaitlist(database, 'outside-window', { phone: '+12125550102', start: '2026-12-13T00:00:00.000Z', end: '2026-12-14T00:00:00.000Z' });
        }
        const confirmationId = challenge(service, appointmentId);
        const result = service.cancelAppointment({ appointmentId, confirmed: true, confirmationId }, OWNER);
        expect(result.waitlistOffer).toBeNull();
        expect(database.prepare('SELECT status FROM slots WHERE id = ?').get(slotId)).toEqual({ status: 'available' });
        expect(database.prepare('SELECT COUNT(*) AS count FROM waitlist_offers').get()).toEqual({ count: 0 });
      } finally {
        database.close();
      }
    }
  });

  it('requires confirmation before cancellation and does not mutate on missing/false confirmation', () => {
    const { database, service } = fixture();
    try {
      const { slotId, appointmentId } = addSlotAndAppointment(database);
      expectCode(() => service.cancelAppointment({ appointmentId, confirmed: true, confirmationId: '' }, OWNER), 'CONFIRMATION_INVALID');
      expectCode(() => service.cancelAppointment({ appointmentId, confirmed: false, confirmationId: 'x'.repeat(40) }, OWNER), 'CONFIRMATION_REQUIRED');
      expect(database.prepare('SELECT status FROM appointments WHERE id = ?').get(appointmentId)).toEqual({ status: 'booked' });
      expect(database.prepare('SELECT status FROM slots WHERE id = ?').get(slotId)).toEqual({ status: 'booked' });
    } finally {
      database.close();
    }
  });
});

describe('waitlist acceptance and expiry', () => {
  it('accepts a live offer only from the listed caller with the correct one-time code', () => {
    const { database, service } = fixture();
    try {
      const { slotId, appointmentId } = addSlotAndAppointment(database);
      addWaitlist(database, 'wait-accept', { phone: FIRST });
      const result = service.cancelAppointment({ appointmentId, confirmed: true, confirmationId: challenge(service, appointmentId) }, OWNER);
      const offerId = result.waitlistOffer!.offerId;
      const claimCode = getClaimCode(database, offerId);
      expectCode(() => acceptWaitlistOffer(database, { offerId, claimCode, callerPhone: SECOND, now: NOW }), 'OFFER_INVALID');
      expectCode(() => acceptWaitlistOffer(database, { offerId, claimCode: '00000000', callerPhone: FIRST, now: NOW }), 'OFFER_INVALID');
      const accepted = acceptWaitlistOffer(database, { offerId, claimCode, callerPhone: FIRST, now: NOW });
      expect(accepted).toMatchObject({ offerId, slotId, appointmentType: 'general_consultation', status: 'accepted' });
      expect(database.prepare('SELECT status FROM slots WHERE id = ?').get(slotId)).toEqual({ status: 'booked' });
      expect(database.prepare('SELECT status FROM waitlist_offers WHERE id = ?').get(offerId)).toEqual({ status: 'accepted' });
      expect(database.prepare("SELECT status FROM waitlist WHERE id = 'wait-accept'").get()).toEqual({ status: 'booked' });
      expect(database.prepare('SELECT patient_phone_e164 FROM appointments WHERE id = ?').get(accepted.appointmentId)).toEqual({ patient_phone_e164: FIRST });
      expectCode(() => acceptWaitlistOffer(database, { offerId, claimCode, callerPhone: FIRST, now: NOW }), 'OFFER_INVALID');
    } finally {
      database.close();
    }
  });

  it('rolls an unanswered hold to a second eligible caller without an inbound SMS, then releases it', () => {
    const { database, service } = fixture();
    try {
      const { slotId, appointmentId } = addSlotAndAppointment(database);
      addWaitlist(database, 'a-owner', {phone: OWNER});
      addWaitlist(database, 'a-partial', { start: '2026-12-11T04:15:00.000Z' });
      addWaitlist(database, 'b-first');
      addWaitlist(database, 'c-second', { phone: SECOND });
      const result = service.cancelAppointment({ appointmentId, confirmed: true, confirmationId: challenge(service, appointmentId) }, OWNER);
      expect(result.waitlistOffer?.waitlistEntryId).toBe('b-first');
      const later = new Date(NOW.getTime() + 16 * 60_000);
      const next = expireWaitlistOffers(database, later);
      expect(next.replacementOffers).toMatchObject([{slotId, waitlistEntryId: 'c-second'}]);
      expect(expireWaitlistOffers(database, later).replacementOffers).toHaveLength(0);
      expect(database.prepare('SELECT status FROM slots').get()).toEqual({status: 'held'});
      expireWaitlistOffers(database, new Date(NOW.getTime() + 32 * 60_000));
      expect(database.prepare('SELECT status FROM slots').get()).toEqual({status: 'available'});
    } finally { database.close(); }
  });

  it('expires unanswered offers, releases the slot, and expires the offered waitlist entry', () => {
    const { database, service } = fixture();
    try {
      const { slotId, appointmentId } = addSlotAndAppointment(database);
      addWaitlist(database, 'wait-expire');
      const cancelled = service.cancelAppointment({ appointmentId, confirmed: true, confirmationId: challenge(service, appointmentId) }, OWNER);
      const offerId = cancelled.waitlistOffer!.offerId;
      const later = new Date(NOW.getTime() + 16 * 60_000);
      const result = expireWaitlistOffers(database, later);
      expect(result.expiredOfferIds).toContain(offerId);
      expect(database.prepare('SELECT status FROM waitlist_offers WHERE id = ?').get(offerId)).toEqual({ status: 'expired' });
      expect(database.prepare("SELECT status FROM waitlist WHERE id = 'wait-expire'").get()).toEqual({ status: 'expired' });
      expect(database.prepare('SELECT status FROM slots WHERE id = ?').get(slotId)).toEqual({ status: 'available' });
      expect(database.prepare("SELECT status FROM sms_outbox WHERE idempotency_key = ?").get(`waitlist-offer:${offerId}`)).toEqual({ status: 'failed' });
      expectCode(() => acceptWaitlistOffer(database, { offerId, claimCode: getClaimCode(database, offerId), callerPhone: FIRST, now: later }), 'OFFER_EXPIRED');
    } finally {
      database.close();
    }
  });

  it('requires affirmative SMS consent and a matching confirmation to join the waitlist', () => {
    const { database, service } = fixture();
    try {
      const start = '2026-12-11T09:00:00+05:30';
      const end = '2026-12-12T18:00:00+05:30';
      expectCode(() => service.joinWaitlist({
        appointmentType: 'general_consultation', windowStart: start, windowEnd: end,
        smsConsent: false, confirmed: true, confirmationId: 'x'.repeat(40),
      }, FIRST), 'WAITLIST_CONSENT_REQUIRED');
      expectCode(() => service.joinWaitlist({
        appointmentType: 'general_consultation', windowStart: '2026-12-10T11:00:00Z',
        windowEnd: '2026-12-11T11:00:00Z', smsConsent: true, confirmed: true, confirmationId: 'x'.repeat(40),
      }, FIRST), 'TIME_NOT_FUTURE');
      const target = {
        appointmentType: 'general_consultation',
        windowStartUtc: '2026-12-11T03:30:00.000Z',
        windowEndUtc: '2026-12-12T12:30:00.000Z',
        smsConsent: true,
      };
      const confirmationId = service.issueConfirmation(FIRST, 'join_waitlist', target, { now: NOW });
      const joined = service.joinWaitlist({
        appointmentType: 'general_consultation', windowStart: start, windowEnd: end,
        smsConsent: true, confirmed: true, confirmationId,
      }, FIRST);
      expect(joined).toMatchObject({ status: 'waiting', idempotent: false });
      expect(database.prepare('SELECT patient_phone_e164, sms_consent, status FROM waitlist WHERE id = ?').get(joined.waitlistId)).toEqual({
        patient_phone_e164: FIRST, sms_consent: 1, status: 'waiting',
      });
      const retry = service.joinWaitlist({
        appointmentType: 'general_consultation', windowStart: start, windowEnd: end,
        smsConsent: true, confirmed: true, confirmationId: 'unused-retry-id',
      }, FIRST);
      expect(retry).toMatchObject({ waitlistId: joined.waitlistId, idempotent: true });
      expect(database.prepare('SELECT COUNT(*) AS count FROM waitlist').get()).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });

  it('queues confirmation SMS idempotently and rejects an idempotency-key content conflict', () => {
    const { database, service } = fixture();
    try {
      const { appointmentId } = addSlotAndAppointment(database);
      const first = service.sendConfirmation({ appointmentId, event: 'booked', idempotencyKey: 'confirm:appt-1' }, OWNER);
      const retry = service.sendConfirmation({ appointmentId, event: 'booked', idempotencyKey: 'confirm:appt-1' }, OWNER);
      expect(first).toMatchObject({ messageStatus: 'queued', idempotent: false });
      expect(retry).toMatchObject({ outboxId: first.outboxId, idempotent: true });
      expect(database.prepare("SELECT COUNT(*) AS count FROM sms_outbox WHERE idempotency_key = 'confirm:appt-1'").get()).toEqual({ count: 1 });
      expectCode(() => service.sendConfirmation({ appointmentId, event: 'cancelled', idempotencyKey: 'confirm:appt-1' }, OWNER), 'IDEMPOTENCY_CONFLICT');
    } finally {
      database.close();
    }
  });
});

it.each(['overlap', 'ambiguous', 'earlier'])(
  'skips an unsafe %s match in favor of the next eligible caller',
  (scenario) => {
    const { database, service } = fixture();
    try {
      const { appointmentId } = addSlotAndAppointment(database);
      addWaitlist(database, 'first', { phone: FIRST });
      addWaitlist(database, 'second', { phone: SECOND });
      const add = (id: string, type: string, time: string) => {
        const start = new Date(`2026-12-11T${time}:00Z`);
        database
          .prepare('INSERT INTO slots VALUES(?,?,?,?,?,?)')
          .run(
            id,
            type,
            start.toISOString(),
            new Date(start.getTime() + 1800000).toISOString(),
            'booked',
            NOW.toISOString(),
          );
        database
          .prepare('INSERT INTO appointments VALUES(?,?,?,?,?,?,?)')
          .run(id, id, FIRST, type, 'booked', NOW.toISOString(), NOW.toISOString());
      };
      if (scenario === 'overlap') add('other', 'follow_up', '04:15');
      if (scenario === 'earlier') add('early', 'general_consultation', '02:30');
      if (scenario === 'ambiguous') {
        add('later', 'general_consultation', '05:00');
        add('another', 'general_consultation', '06:30');
      }
      const result = service.cancelAppointment(
        { appointmentId, confirmed: true, confirmationId: challenge(service, appointmentId) },
        OWNER,
      );
      expect(result.waitlistOffer?.waitlistEntryId).toBe('second');
    } finally {
      database.close();
    }
  },
);

it('rolls the entire move back if the next offer cannot be queued', () => {
  const { database, service } = fixture();
  try {
    const { appointmentId } = addSlotAndAppointment(database);
    addWaitlist(database, 'first', { phone: FIRST });
    addWaitlist(database, 'second', { phone: SECOND });
    database
      .prepare(
        `INSERT INTO slots VALUES ('later','general_consultation','2026-12-11T06:00:00.000Z','2026-12-11T06:30:00.000Z','booked',?)`,
      )
      .run(NOW.toISOString());
    database
      .prepare(`INSERT INTO appointments VALUES ('original','later',?,'general_consultation','booked',?,?)`)
      .run(FIRST, NOW.toISOString(), NOW.toISOString());
    const offer = service.cancelAppointment(
      { appointmentId, confirmed: true, confirmationId: challenge(service, appointmentId) },
      OWNER,
    ).waitlistOffer!;
    const body = database
      .prepare('SELECT body FROM sms_outbox WHERE id=?')
      .pluck()
      .get(offer.outboxId) as string;
    const claimCode = body.match(/MOVE ([A-F0-9]{8})/)![1]!;
    database.exec(
      `CREATE TRIGGER reject_second BEFORE INSERT ON sms_outbox BEGIN SELECT RAISE(ABORT,'queue unavailable'); END`,
    );
    expect(() =>
      service.acceptWaitlistOffer({ offerId: offer.offerId, claimCode, command: 'MOVE' }, FIRST),
    ).toThrow('queue unavailable');
    expect(database.prepare("SELECT slot_id FROM appointments WHERE id='original'").pluck().get()).toBe(
      'later',
    );
    expect(database.prepare("SELECT status FROM slots WHERE id='later'").pluck().get()).toBe('booked');
    expect(database.prepare("SELECT status FROM slots WHERE id='cancel-slot'").pluck().get()).toBe('held');
    expect(database.prepare('SELECT status FROM waitlist_offers').all()).toEqual([{ status: 'queued' }]);
  } finally {
    database.close();
  }
});
