import { demoLimits, reserveSms } from '../server/limits.js';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { bindSmsEnvironment } from '../db/connection.js';
import { cachedStatement } from '../db/statements.js';
import { maskPhone, type SmsSendResult, type SmsTransport } from './twilio-sms.js';

interface OutboxRow {
  id: string;
  idempotency_key: string;
  to_phone_e164: string;
  body: string;
  message_type: string;
  status: 'queued' | 'sent' | 'failed';
  provider_message_sid: string | null;
  attempt_count: number;
}

export interface DispatchSummary {
  attempted: number;
  sentIds: string[];
  failedIds: string[];
  busyIds: string[];
}

export interface OutboxDispatcherOptions {
  leaseMs?: number;
  logger?: Pick<Console, 'info' | 'warn'>;
  clock?: () => Date;
}

interface ClaimedMessage extends OutboxRow {
  leaseToken: string;
}

function processingStartedAt(value: string | null): number | null {
  if (!value?.startsWith('PROCESSING:')) return null;
  const timestamp = Number(value.split(':')[1]);
  return Number.isFinite(timestamp) ? timestamp : null;
}

export class OutboxDispatcher {
  readonly #dailyLimit = demoLimits().sms;
  readonly #database: Database.Database;
  readonly #transport: SmsTransport;
  readonly #leaseMs: number;
  readonly #logger: Pick<Console, 'info' | 'warn'>;
  readonly #clock: () => Date;

  get mode(): SmsTransport['mode'] {
    return this.#transport.mode;
  }

  constructor(database: Database.Database, transport: SmsTransport, options: OutboxDispatcherOptions = {}) {
    bindSmsEnvironment(database, transport.mode);
    this.#database = database;
    this.#transport = transport;
    this.#leaseMs = options.leaseMs ?? 60_000;
    this.#logger = options.logger ?? console;
    this.#clock = options.clock ?? (() => new Date());
    if (!Number.isInteger(this.#leaseMs) || this.#leaseMs < 1_000 || this.#leaseMs > 10 * 60_000) {
      throw new RangeError('Outbox lease must be between 1 second and 10 minutes.');
    }
  }

  // Local tests can observe simulated delivery immediately. Network I/O is worker-only.
  flushSimulation(): Promise<DispatchSummary> | undefined {
    if (this.mode === 'mock') return this.dispatchQueued();
  }

  async dispatchQueued(limit = 100): Promise<DispatchSummary> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new RangeError('Dispatch limit must be from 1 to 500.');
    const rows = cachedStatement(this.#database, `
      SELECT id, idempotency_key, to_phone_e164, body, message_type, status, provider_message_sid, attempt_count
      FROM sms_outbox WHERE status = 'queued' AND (provider_message_sid IS NULL OR provider_message_sid LIKE 'PROCESSING:%')
      ORDER BY created_at_utc ASC, rowid ASC LIMIT ?
    `).all(limit) as OutboxRow[];
    const summary: DispatchSummary = { attempted: 0, sentIds: [], failedIds: [], busyIds: [] };

    for (const row of rows) {
      const claimed = this.#claim(row.id);
      if (!claimed) {
        summary.busyIds.push(row.id);
        continue;
      }
      summary.attempted += 1;
      let result: SmsSendResult;
      try {
        result = await this.#transport.send({
          outboxId: claimed.id,
          to: claimed.to_phone_e164,
          body: claimed.body,
          idempotencyKey: claimed.idempotency_key,
        });
      } catch {
        cachedStatement(this.#database, `
          UPDATE sms_outbox
          SET status = 'failed', provider_message_sid = NULL
          WHERE id = ? AND status = 'queued' AND provider_message_sid = ?
        `).run(claimed.id, claimed.leaseToken);
        summary.failedIds.push(claimed.id);
        this.#logger.warn(`SMS outbox delivery failed id=${claimed.id} attempt=${claimed.attempt_count} to=${maskPhone(claimed.to_phone_e164)}`);
        continue;
      }

      try {
        const markSent = this.#database.transaction(() => {
          const isMock = result.mode === 'mock';
          const updated = cachedStatement(this.#database, `
            UPDATE sms_outbox
            SET status = ?, provider_message_sid = ?, sent_at_utc = ?
            WHERE id = ? AND status = 'queued' AND provider_message_sid = ?
          `).run(
            isMock ? 'queued' : 'sent',
            result.providerMessageSid,
            this.#clock().toISOString(),
            claimed.id,
            claimed.leaseToken,
          );
          if (updated.changes === 1 && !isMock && claimed.message_type === 'waitlist_offer' && claimed.idempotency_key.startsWith('waitlist-offer:')) {
            const offerId = claimed.idempotency_key.slice('waitlist-offer:'.length);
            cachedStatement(this.#database, "UPDATE waitlist_offers SET status = 'sent' WHERE id = ? AND status = 'queued'").run(offerId);
          }
          return updated.changes;
        });
        if (markSent.immediate() === 1) {
          summary.sentIds.push(claimed.id);
          this.#logger.info(`SMS outbox ${result.mode === 'mock' ? 'mock-recorded' : 'sent'} id=${claimed.id} mode=${result.mode} to=${maskPhone(claimed.to_phone_e164)}`);
        } else {
          // The provider accepted the message but the database lease was lost.
          // Do not automatically resend; reconcile with the provider SID instead.
          summary.busyIds.push(claimed.id);
          this.#logger.warn(`SMS outbox lease changed after provider acceptance id=${claimed.id}`);
        }
      } catch {
        // External delivery succeeded; leave the lease for reconciliation instead of risking a duplicate send.
        summary.busyIds.push(claimed.id);
        this.#logger.warn(`SMS provider accepted message but outbox status update failed id=${claimed.id}`);
      }
    }
    return summary;
  }

  /** Explicit manual retry; keeps the idempotency key and prior attempt count. */
  retryFailed(id: string): boolean {
    if (typeof id !== 'string' || !id.trim()) throw new TypeError('Outbox message ID is required.');
    const result = cachedStatement(this.#database, `
      UPDATE sms_outbox SET status = 'queued', provider_message_sid = NULL
      WHERE id = ? AND status = 'failed'
    `).run(id.trim());
    return result.changes === 1;
  }

  #claim(id: string): ClaimedMessage | null {
    const now = this.#clock();
    const nowMs = now.getTime();
    const leaseToken = `PROCESSING:${nowMs}:${randomUUID()}`;
    const tx = this.#database.transaction(() => {
      const current = cachedStatement(this.#database, `
        SELECT id, idempotency_key, to_phone_e164, body, message_type, status, provider_message_sid, attempt_count
        FROM sms_outbox WHERE id = ?
      `).get(id) as OutboxRow | undefined;
      if (!current || current.status !== 'queued') return null;
      if (current.provider_message_sid) {
        const started = processingStartedAt(current.provider_message_sid);
        if (started === null || nowMs - started < this.#leaseMs) return null;
      }
      if (current.message_type === 'waitlist_offer') {
        const active = cachedStatement(this.#database, `SELECT 1 FROM waitlist_offers
          WHERE id = ? AND status = 'queued' AND expires_at_utc > ?`).get(
          current.idempotency_key.slice('waitlist-offer:'.length), now.toISOString());
        if (!active) {
          cachedStatement(this.#database, "UPDATE sms_outbox SET status = 'failed' WHERE id = ?").run(id);
          return null;
        }
      }
      if (this.mode === 'twilio') {
        if (!reserveSms(this.#database,now,this.#dailyLimit)) {
          // Do not resurrect a backlog of stale confirmations at midnight.
          cachedStatement(this.#database, "UPDATE sms_outbox SET status = 'failed' WHERE id = ?").run(id);
          this.#logger.warn('SMS daily budget reached. Review failed outbox rows.');
          return null;
        }
      }
      const updated = cachedStatement(this.#database, `
        UPDATE sms_outbox
        SET provider_message_sid = ?, attempt_count = attempt_count + 1
        WHERE id = ? AND status = 'queued' AND provider_message_sid IS ?
      `).run(leaseToken, id, current.provider_message_sid);
      if (updated.changes !== 1) return null;
      return { ...current, attempt_count: current.attempt_count + 1, provider_message_sid: leaseToken, leaseToken };
    });
    return tx.immediate();
  }
}
