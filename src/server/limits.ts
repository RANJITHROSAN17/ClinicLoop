import type Database from 'better-sqlite3';
import { normalizePhoneE164 } from '../domain/validation.js';

function positive(env: NodeJS.ProcessEnv, name: string, fallback: number, cap: number): number {
  const value = Number(env[name]?.trim() || fallback);
  if (!Number.isInteger(value) || value < 1 || value > cap) throw new Error(`${name} must be 1–${cap}.`);
  return value;
}

export function demoLimits(env = process.env) {
  return {
    seconds: positive(env, 'CALL_MAX_SECONDS', 300, 900),
    turns: positive(env, 'CALL_MAX_TURNS', 30, 100),
    concurrent: positive(env, 'CALL_MAX_CONCURRENT', 4, 20),
    hourly: positive(env, 'CALL_HOURLY_LIMIT', 30, 500),
    perCaller: positive(env, 'CALLER_HOURLY_LIMIT', 6, 100),
    sms: positive(env, 'SMS_DAILY_LIMIT', 40, 500),
    allowed: new Set(
      (env.DEMO_CALLERS ?? '')
        .split(',')
        .filter((s) => s.trim())
        .map(normalizePhoneE164),
    ),
  };
}

export function withinCallBudget(
  db: Database.Database,
  phone: string,
  limits: ReturnType<typeof demoLimits>,
) {
  if (limits.allowed.size && !limits.allowed.has(phone)) return false;
  const row = db
    .prepare(
      `SELECT count(*) AS total, count(*) FILTER (WHERE from_phone_e164=?) AS mine
    FROM call_logs WHERE created_at_utc >= ?`,
    )
    .get(phone, new Date(Date.now() - 3_600_000).toISOString()) as { total: number; mine: number };
  return row.total < limits.hourly && row.mine < limits.perCaller;
}

export function reserveSms(db: Database.Database, now: Date, maximum: number): boolean {
  return (
    db
      .prepare(
        `INSERT INTO sms_budget VALUES (?,1)
    ON CONFLICT(utc_day) DO UPDATE SET attempted=attempted+1 WHERE attempted < ?`,
      )
      .run(now.toISOString().slice(0, 10), maximum).changes === 1
  );
}
