import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db/connection.js';
import { cachedStatement } from '../src/db/statements.js';

const temporaryDirectories: string[] = [];

function temporaryDatabasePath(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'clinicloop-tuning-'));
  temporaryDirectories.push(directory);
  return path.join(directory, 'clinicloop.sqlite');
}

afterEach(() => {
  while (temporaryDirectories.length > 0) {
    const directory = temporaryDirectories.pop();
    if (directory) rmSync(directory, { recursive: true, force: true });
  }
});

function planDetail(database: ReturnType<typeof openDatabase>, sql: string): string {
  const rows = cachedStatement(database, `EXPLAIN QUERY PLAN ${sql}`).all() as Array<Record<string, unknown>>;
  return rows.map((row) => String(row.detail ?? '')).join(' | ');
}

describe('SQLite runtime tuning', () => {
  it('opens file databases with WAL, synchronous=NORMAL, foreign keys, and a busy timeout', () => {
    const database = openDatabase({ databasePath: temporaryDatabasePath() });
    try {
      expect(database.pragma('journal_mode', { simple: true })).toBe('wal');
      // 1 === NORMAL: the standard WAL pairing, fewer fsyncs than the FULL default.
      expect(database.pragma('synchronous', { simple: true })).toBe(1);
      expect(database.pragma('foreign_keys', { simple: true })).toBe(1);
      expect(database.pragma('busy_timeout', { simple: true })).toBe(5000);
      expect(database.pragma('foreign_key_check')).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('reuses one compiled statement per database and SQL text', () => {
    const first = openDatabase({ databasePath: temporaryDatabasePath() });
    const second = openDatabase({ databasePath: temporaryDatabasePath() });
    try {
      const sql = 'SELECT COUNT(*) AS count FROM slots';
      const statementA = cachedStatement(first, sql);
      const statementB = cachedStatement(first, sql);
      expect(statementA).toBe(statementB);
      expect(cachedStatement(second, sql)).not.toBe(statementA);
      expect((statementA.get() as { count: number }).count).toBe(0);
      // Cached statements remain safe to reuse with fresh bindings.
      expect((statementA.get() as { count: number }).count).toBe(0);
    } finally {
      first.close();
      second.close();
    }
  });

  it('plans hot lookup paths through the declared indexes', () => {
    const database = openDatabase({ databasePath: temporaryDatabasePath() });
    try {
      expect(planDetail(database, `
        SELECT id FROM slots
        WHERE appointment_type = 'general_consultation' AND status = 'available'
          AND starts_at_utc > '2027-01-01T00:00:00.000Z' AND starts_at_utc >= '2027-01-01T00:00:00.000Z'
          AND starts_at_utc < '2027-01-08T00:00:00.000Z'
        ORDER BY starts_at_utc ASC LIMIT 5
      `)).toContain('idx_slots_available_by_type_time');

      expect(planDetail(database, `
        SELECT id FROM waitlist
        WHERE appointment_type = 'general_consultation' AND status = 'waiting' AND sms_consent = 1
          AND window_start_utc < '2027-01-08T00:00:00.000Z' AND window_end_utc > '2027-01-01T00:00:00.000Z'
        ORDER BY created_at_utc ASC, id ASC LIMIT 1
      `)).toContain('idx_waitlist_fifo_match');

      expect(planDetail(database, `
        SELECT a.id FROM appointments AS a JOIN slots AS s ON s.id = a.slot_id
        WHERE a.patient_phone_e164 = '+15005550006' AND a.status = 'booked' AND s.starts_at_utc > '2027-01-01T00:00:00.000Z'
        ORDER BY s.starts_at_utc ASC LIMIT 10
      `)).toContain('idx_appointments_by_phone_status');
    } finally {
      database.close();
    }
  });
});
