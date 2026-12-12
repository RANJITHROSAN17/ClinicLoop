import { snapshot } from '../server/dashboard.js';
import { openDatabase } from '../db/connection.js';
import { extendDemoSchedule } from '../db/seed.js';
import { SchedulingService } from '../domain/scheduling.js';
import { ToolRegistry } from '../tools/registry.js';
import { MockSmsTransport } from '../services/twilio-sms.js';
import { OutboxDispatcher } from '../services/outbox.js';
import { CallSession } from '../agent/call-state.js';
import { AgentOrchestrator } from '../agent/orchestrator.js';
import { MockProvider, type AgentProvider } from '../agent/llm.js';
import { parseOfferReply, passWaitlistOffer } from '../domain/waitlist.js';
import { ClinicLoopError } from '../domain/errors.js';

// Fictional handsets share a fresh schedule, never the deployment DB.
export function createJudgeRoom(
  provider: AgentProvider = new MockProvider(),
  chain = false,
  patient = false,
) {
  const db = openDatabase({ databasePath: ':memory:' });
  try {
    extendDemoSchedule(db);
    const service = new SchedulingService(db);
    const sms = new MockSmsTransport();
    const outboxDispatcher = new OutboxDispatcher(db, sms, { logger: { info() {}, warn() {} } });
    const agent = new AgentOrchestrator(service, new ToolRegistry(service), provider, {
      outboxDispatcher,
    });
    const phones = {
      A: new CallSession({ callSid: 'callerA', fromPhone: '+15005550006' }),
      B: new CallSession({ callSid: 'callerB', fromPhone: '+15005550007' }),
      C: new CallSession({ callSid: 'callerC', fromPhone: '+15005550008' }),
    };
    // Rehearse a busy clinic with pre-existing, fictional appointments and opt-ins.
    if (chain) {
      const openings = db
        .prepare(
          "SELECT id,starts_at_utc,ends_at_utc FROM slots WHERE appointment_type='general_consultation' ORDER BY starts_at_utc LIMIT 3",
        )
        .all() as { id: string; starts_at_utc: string; ends_at_utc: string }[];
      const first = openings[0]!,
        later = openings[2]!;
      const now = new Date().toISOString();
      for (const [id, slot] of [
        ['A', first],
        ['B', later],
      ] as const) {
        db.prepare("UPDATE slots SET status='booked' WHERE id=?").run(slot.id);
        db.prepare(
          `INSERT INTO appointments (id,slot_id,patient_phone_e164,appointment_type,status,created_at_utc,updated_at_utc)
          VALUES (?,?,?,'general_consultation','booked',?,?)`,
        ).run(id, slot.id, phones[id].fromPhone, now, now);
      }
      for (const id of ['B', 'C'] as const)
        db.prepare(
          `INSERT INTO waitlist (id,patient_phone_e164,appointment_type,window_start_utc,window_end_utc,sms_consent,status,created_at_utc)
        VALUES (?,?,'general_consultation',?,?,1,'waiting',?)`,
        ).run(id, phones[id].fromPhone, first.starts_at_utc, later.ends_at_utc, now);
    }
    let delivered = 0;
    function view() {
      const { slots, zone, queue, recovered, moved, minutesEarlier } = snapshot(db, provider.mode, 'mock');
      const messages = sms.sentMessages.slice(delivered).map((m) => ({
        phone: m.to === phones.A.fromPhone ? 'A' : m.to === phones.B.fromPhone ? 'B' : 'C',
        body: m.body,
      }));
      delivered = sms.sentMessages.length;
      return {
        agent: provider.mode,
        slots: slots.filter(
          (slot, i) =>
            i < (patient ? 10 : chain ? 6 : 5) || (slot as { status: string }).status !== 'available',
        ),
        zone,
        queue,
        recovered,
        moved,
        minutesEarlier,
        messages,
      };
    }
    function reply(phone: CallSession, text: string) {
      const parsed = parseOfferReply(text);
      if (!parsed) return 'No matching offer. Use the exact reply in the SMS.';
      const { command, code } = parsed;
      const message = sms.sentMessages.find(
        (m) =>
          m.idempotencyKey.startsWith('waitlist-offer:') &&
          m.to === phone.fromPhone &&
          m.body.includes(' ' + code + ' '),
      );
      if (!message) return 'Claim rejected. No matching offer for this phone.';
      const offerId = message.idempotencyKey.slice('waitlist-offer:'.length);
      try {
        if (command === 'PASS') {
          passWaitlistOffer(db, { offerId, claimCode: code, callerPhone: phone.fromPhone });
          return 'Opening skipped. Your waitlist request stays active for other times.';
        }
        db.transaction(() => {
          const accepted = service.acceptWaitlistOffer(
            { offerId, claimCode: code, command },
            phone.fromPhone,
          );
          service.sendConfirmation(
            {
              appointmentId: accepted.appointmentId,
              event: 'waitlist_accepted',
              idempotencyKey: `judge:${offerId}`,
            },
            phone.fromPhone,
          );
        }).immediate();
        return 'Offer accepted. Check the new booking in the schedule.';
      } catch (error) {
        if (!(error instanceof ClinicLoopError)) throw error;
        return 'Claim rejected. Check the recipient, expiry and whether the offer was already used.';
      }
    }
    return {
      view,
      async turn(id: 'A' | 'B' | 'C', mode: 'voice' | 'sms' | 'interrupt', text: string) {
        const phone = phones[id];
        service.expireOffers();
        let answer: string;
        if (mode === 'sms') answer = reply(phone, text);
        else if (mode === 'interrupt') {
          phone.interrupt();
          answer = 'Interrupted. The previous confirmation is no longer valid.';
        } else {
          try {
            answer = await agent.handleTurn(phone, text, phone.beginTurn().signal);
          } catch (error) {
            if (provider.mode !== 'gemini') throw error;
            phone.interrupt();
            answer =
              error && typeof error === 'object' && 'status' in error && error.status === 429
                ? 'Gemini quota or local request limit reached. Check usage before starting another session.'
                : 'Gemini turn failed. Check your connection and model settings, then try again.';
          }
        }
        await outboxDispatcher.flushSimulation();
        return { ...view(), phone: id, answer, mode, pending: Boolean(phone.pendingConfirmation) };
      },
      async tick() {
        if (!service.expireOffers().expiredOfferIds.length) return;
        await outboxDispatcher.flushSimulation();
        return view();
      },
      close() {
        phones.A.close();
        phones.B.close();
        phones.C.close();
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
