import { snapshot } from '../server/dashboard.js';
import { openDatabase } from '../db/connection.js';
import { seedFictionalFixtures } from '../db/seed.js';
import { SchedulingService } from '../domain/scheduling.js';
import { ToolRegistry } from '../tools/registry.js';
import { MockSmsTransport } from '../services/twilio-sms.js';
import { OutboxDispatcher } from '../services/outbox.js';
import { CallSession } from '../agent/call-state.js';
import { AgentOrchestrator } from '../agent/orchestrator.js';
import { MockProvider } from '../agent/llm.js';

/** Each browser rehearses against a private schedule. Identity, AI and SMS are not configurable here. */
export async function createRehearsal() {
  const db = openDatabase({ databasePath: ':memory:' });
  try {
    seedFictionalFixtures(db, new Date());
    const service = new SchedulingService(db);
    const transport = new MockSmsTransport();
    const outboxDispatcher = new OutboxDispatcher(db, transport, { logger: { info() {}, warn() {} } });
    const agent = new AgentOrchestrator(service, new ToolRegistry(service), new MockProvider(), {
      outboxDispatcher,
    });
    const owner = new CallSession({ callSid: 'demo', fromPhone: '+15005550006' });
    const turn = (call: CallSession, text: string) => agent.handleTurn(call, text, call.beginTurn().signal);
    for (const [i, type] of [
      'follow up',
      'vaccination',
      'general consultation',
      'general consultation',
    ].entries()) {
      const caller = new CallSession({ callSid: `fixture${i}`, fromPhone: `+1212555010${i}` });
      await turn(caller, `Book a ${type}`);
      await turn(caller, 'yes');
      caller.close();
    }
    let question = '',
      answer = '';
    const nextOffer = () =>
      db
        .prepare("SELECT id FROM waitlist_offers WHERE status='queued' ORDER BY expires_at_utc LIMIT 1")
        .pluck()
        .get() as string | undefined;
    return {
      view() {
        return {
          ...snapshot(db, 'mock', 'mock'),
          rehearsal: {
            question,
            answer,
            pending: owner.pendingConfirmation?.action,
            canClaim: Boolean(nextOffer()),
          },
        };
      },
      async ask(text: string) {
        service.expireOffers();
        question = text;
        answer = await turn(owner, text);
      },
      interrupt() {
        owner.interrupt();
        question = 'Interrupted';
        answer = 'The previous request was stopped. What would you like instead?';
      },
      async claim() {
        service.expireOffers();
        await outboxDispatcher.dispatchQueued();
        const offerId = nextOffer();
        const message = transport.sentMessages.find((m) => m.idempotencyKey === `waitlist-offer:${offerId}`);
        const reply = message?.body.match(/Reply (YES|MOVE) ([A-F0-9]{8})/);
        const claimCode = reply?.[2];
        const command = reply?.[1] === 'MOVE' ? 'MOVE' : 'YES';
        question = 'Waitlist · simulated SMS';
        if (!offerId || !message || !claimCode) {
          answer = 'There is no active offer to claim.';
          return;
        }
        const accepted = service.acceptWaitlistOffer({ offerId, claimCode, command }, message.to);
        service.sendConfirmation(
          {
            appointmentId: accepted.appointmentId,
            event: 'waitlist_accepted',
            idempotencyKey: `demo:${offerId}`,
          },
          message.to,
        );
        await outboxDispatcher.dispatchQueued();
        answer =
          command === 'MOVE'
            ? 'The visit moved earlier. No real SMS was sent.'
            : 'The held slot is now booked by the waitlisted caller. No real SMS was sent.';
      },
      close() {
        owner.close();
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
