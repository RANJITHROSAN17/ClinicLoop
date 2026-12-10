import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/connection.js';
import { seedDatabase } from '../src/db/seed.js';

const FIXED_NOW = new Date('2026-12-10T12:00:00.000Z');
const temporaryDirectories: string[] = [];

function temporaryDatabasePath(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'clinicloop-m1-'));
  temporaryDirectories.push(directory);
  return path.join(directory, 'clinicloop.sqlite');
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

describe('M1 SQLite schema and fictional seed', () => {
  it('creates all required tables and supporting indexes with foreign keys enabled', () => {
    const database = openDatabase({ databasePath: ':memory:' });
    try {
      const tables = database.prepare(`
        SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name
      `).all().map((row) => (row as { name: string }).name);
      expect(tables).toEqual(expect.arrayContaining([
        'slots', 'appointments', 'waitlist', 'waitlist_offers', 'sms_outbox', 'call_logs',
      ]));
      expect(database.pragma('foreign_keys', { simple: true })).toBe(1);

      const indexes = database.prepare(`
        SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL
      `).all() as Array<{ name: string; sql: string }>;
      expect(indexes.map((index) => index.name)).toEqual(expect.arrayContaining([
        'uq_active_appointment_per_slot', 'uq_active_offer_per_slot', 'idx_slots_available_by_type_time',
      ]));
      expect(indexes.find((index) => index.name === 'uq_active_appointment_per_slot')?.sql).toContain("WHERE status = 'booked'");
      expect(indexes.find((index) => index.name === 'uq_active_offer_per_slot')?.sql).toContain("WHERE status IN ('queued', 'sent')");
      expect(database.pragma('foreign_key_check')).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('seeds realistic future demo data idempotently relative to the supplied runtime date', () => {
    const databasePath = temporaryDatabasePath();
    const first = seedDatabase(databasePath, FIXED_NOW);
    const second = seedDatabase(databasePath, FIXED_NOW);
    expect(first).toEqual({ slotsCreatedOrPresent: 50, appointmentsCreatedOrPresent: 3, waitlistCreatedOrPresent: 4 });
    expect(second).toEqual(first);

    const database = openDatabase({ databasePath });
    try {
      const summary = database.prepare(`
        SELECT
          (SELECT COUNT(*) FROM slots) AS slots,
          (SELECT COUNT(*) FROM appointments WHERE status = 'booked') AS booked,
          (SELECT COUNT(*) FROM waitlist WHERE status = 'waiting' AND sms_consent = 1) AS waiting
      `).get() as { slots: number; booked: number; waiting: number };
      expect(summary).toEqual({ slots: 50, booked: 3, waiting: 4 });

      const earliestSlot = database.prepare('SELECT MIN(starts_at_utc) AS starts_at_utc FROM slots').get() as { starts_at_utc: string };
      expect(Date.parse(earliestSlot.starts_at_utc)).toBeGreaterThan(FIXED_NOW.getTime());
      expect(database.pragma('foreign_key_check')).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('enforces phone, status, foreign-key, and active-booking constraints in SQLite', () => {
    const database = openDatabase({ databasePath: ':memory:' });
    try {
      expect(() => database.prepare(`
        INSERT INTO appointments (id, slot_id, patient_phone_e164, appointment_type, status, created_at_utc, updated_at_utc)
        VALUES ('bad-fk', 'missing-slot', '+15005550006', 'general_consultation', 'booked', '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z')
      `).run()).toThrow();

      const start = '2027-01-01T04:00:00.000Z';
      database.prepare(`
        INSERT INTO slots (id, appointment_type, starts_at_utc, ends_at_utc, status, created_at_utc)
        VALUES ('slot-1', 'general_consultation', ?, '2027-01-01T04:30:00.000Z', 'booked', '2026-12-10T00:00:00.000Z')
      `).run(start);
      expect(() => database.prepare(`
        INSERT INTO appointments (id, slot_id, patient_phone_e164, appointment_type, status, created_at_utc, updated_at_utc)
        VALUES ('bad-phone', 'slot-1', 'not-a-phone', 'general_consultation', 'booked', '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z')
      `).run()).toThrow();

      database.prepare(`
        INSERT INTO appointments (id, slot_id, patient_phone_e164, appointment_type, status, created_at_utc, updated_at_utc)
        VALUES ('appointment-1', 'slot-1', '+15005550006', 'general_consultation', 'booked', '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z')
      `).run();
      expect(() => database.prepare(`
        INSERT INTO appointments (id, slot_id, patient_phone_e164, appointment_type, status, created_at_utc, updated_at_utc)
        VALUES ('appointment-2', 'slot-1', '+15005550007', 'general_consultation', 'booked', '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z')
      `).run()).toThrow();

      database.prepare("UPDATE appointments SET status = 'cancelled' WHERE id = 'appointment-1'").run();
      expect(() => database.prepare(`
        INSERT INTO appointments (id, slot_id, patient_phone_e164, appointment_type, status, created_at_utc, updated_at_utc)
        VALUES ('appointment-3', 'slot-1', '+15005550007', 'general_consultation', 'booked', '2026-12-10T00:00:00.000Z', '2026-12-10T00:00:00.000Z')
      `).run()).not.toThrow();
    } finally {
      database.close();
    }
  });
});
