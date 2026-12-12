import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import type Database from 'better-sqlite3';
import path from 'node:path';
import { CLINIC_NAME, CLINIC_TIMEZONE } from '../config.js';

// Select only operational fields. Never send numbers, message bodies, claim codes or provider IDs.
export function snapshot(db: Database.Database, agent: string, sms: string) {
  const now = new Date().toISOString();
  return {
    now,
    agent,
    sms,
    clinic: CLINIC_NAME,
    zone: CLINIC_TIMEZONE,
    slots: db
      .prepare(
        `SELECT s.starts_at_utc AS at, s.appointment_type AS type, s.status,
        substr(a.patient_phone_e164,-3) AS ending, o.expires_at_utc AS expires
      FROM slots s LEFT JOIN appointments a ON a.slot_id=s.id AND a.status='booked'
      LEFT JOIN waitlist_offers o ON o.slot_id=s.id AND o.status IN ('sent','queued')
      WHERE s.starts_at_utc > ? ORDER BY s.starts_at_utc LIMIT 300`,
      )
      .all(now),
    queue: db
      .prepare(
        `SELECT appointment_type AS type, window_start_utc AS start, window_end_utc AS end,
      substr(patient_phone_e164,-3) AS ending,status FROM waitlist WHERE status IN ('waiting','offered')
      AND window_end_utc > ? ORDER BY created_at_utc LIMIT 300`,
      )
      .all(now),
    lastTurnMs: db
      .prepare(
        `WITH events AS (
      SELECT json_extract(event.value,'$.type') AS kind,
             json_extract(event.value,'$.at') AS at,
             lag(json_extract(event.value,'$.at')) OVER (PARTITION BY c.id ORDER BY event.key) AS prior,
             lag(json_extract(event.value,'$.type')) OVER (PARTITION BY c.id ORDER BY event.key) AS previous
      FROM (SELECT id, metadata_json FROM call_logs ORDER BY created_at_utc DESC LIMIT 10) c,
           json_each(c.metadata_json,'$.events') event
    ) SELECT round((julianday(at)-julianday(prior))*86400000) FROM events
      WHERE kind='turn_completed' AND previous='prompt_received' ORDER BY at DESC LIMIT 1`,
      )
      .pluck()
      .get(),
    ...(db
      .prepare(
        `SELECT count(*) FILTER (WHERE m.offer_id IS NULL) AS recovered,
      count(m.offer_id) AS moved,
      coalesce(sum(round((julianday(m.original_start_utc)-julianday(s.starts_at_utc))*1440)),0) AS minutesEarlier
      FROM waitlist_offers o JOIN slots s ON s.id=o.slot_id
      LEFT JOIN waitlist_moves m ON m.offer_id=o.id WHERE o.status='accepted'`,
      )
      .get() as { recovered: number; moved: number; minutesEarlier: number }),
    events: db
      .prepare(
        `SELECT created_at_utc AS at,message_type AS kind, substr(to_phone_e164,-3) AS ending,
        CASE WHEN provider_message_sid LIKE 'SM-MOCK-%' THEN 'simulated'
          WHEN status='sent' THEN coalesce(delivery,'accepted') ELSE status END AS detail
      FROM sms_outbox LEFT JOIN sms_receipts ON provider_sid=provider_message_sid
      UNION ALL SELECT updated_at_utc,'appointment',substr(patient_phone_e164,-3),status FROM appointments
      UNION ALL SELECT created_at_utc,'waitlist',substr(patient_phone_e164,-3),status FROM waitlist
      UNION ALL SELECT o.responded_at_utc,CASE WHEN m.offer_id IS NULL THEN 'recovered' ELSE 'moved' END,NULL,'booked'
        FROM waitlist_offers o LEFT JOIN waitlist_moves m ON m.offer_id=o.id WHERE o.status='accepted'
      UNION ALL SELECT responded_at_utc,'waitlist',NULL,'declined' FROM waitlist_offers WHERE status='declined'
      UNION ALL SELECT json_extract(metadata_json,'$.events[#-1].at'),'call',substr(from_phone_e164,-3),outcome FROM call_logs
      ORDER BY at DESC LIMIT 40`,
      )
      .all(),
  };
}

export function dashboardRoutes(password?: string) {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'");
    next();
  });
  if (password !== undefined) {
    if (password.length < 16) throw new Error('Use a dashboard password of at least 16 characters.');
    const digest = (value: string) => createHash('sha256').update(value).digest();
    const expected = digest(`Basic ${Buffer.from(`clinic:${password}`).toString('base64')}`);
    router.use((req, res, next) => {
      if (timingSafeEqual(expected, digest(req.header('authorization') ?? ''))) return next();
      res.set('WWW-Authenticate', 'Basic realm="ClinicLoop"').sendStatus(401);
    });
  }
  router.get('/inter.woff2', (_req, res) =>
    res.sendFile(path.resolve('node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2')),
  );
  router.use(express.static(path.resolve('dashboard')));
  return router;
}
