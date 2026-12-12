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
import { ClinicLoopError } from '../domain/errors.js';

// A pair of fictional handsets share a fresh schedule, never the deployment DB.
export function createJudgeRoom(provider: AgentProvider = new MockProvider()) {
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
    };
    let delivered = 0;
    function view() {
      const { slots, zone, queue, recovered } = snapshot(db, provider.mode, 'mock');
      const messages = sms.sentMessages
        .slice(delivered)
        .map((m) => ({ phone: m.to === phones.A.fromPhone ? 'A' : 'B', body: m.body }));
      delivered = sms.sentMessages.length;
      return {
        agent: provider.mode,
        slots: slots.filter((slot, i) => i < 5 || (slot as { status: string }).status !== 'available'),
        zone,
        queue,
        recovered,
        messages,
      };
    }
    function reply(phone: CallSession, text: string) {
      const code = /^YES\s+([A-F0-9]{8})$/i.exec(text.trim())?.[1]?.toUpperCase();
      const message =
        code &&
        sms.sentMessages.find(
          (m) => m.idempotencyKey.startsWith('waitlist-offer:') && m.body.includes('YES ' + code + ' '),
        );
      if (!code || !message) return 'No matching offer. Reply YES followed by the eight-character code.';
      const offerId = message.idempotencyKey.slice('waitlist-offer:'.length);
      try {
        db.transaction(() => {
          const accepted = service.acceptWaitlistOffer({ offerId, claimCode: code }, phone.fromPhone);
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
      async turn(id: 'A' | 'B', mode: 'voice' | 'sms' | 'interrupt', text: string) {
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
        return { ...view(), phone: id, answer, mode };
      },
      async tick() {
        if (!service.expireOffers().expiredOfferIds.length) return;
        await outboxDispatcher.flushSimulation();
        return view();
      },
      close() {
        phones.A.close();
        phones.B.close();
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
