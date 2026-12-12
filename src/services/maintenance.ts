import { extendDemoSchedule } from '../db/seed.js';
import type { ClinicLoopAppContext } from '../server/app.js';

/** Recover queued work on startup; expiry must run even if a send is slow. */
export function startMaintenance(context: ClinicLoopAppContext, rollingSlots: boolean): () => void {
  let dispatching = false;
  let nextRefresh = 0;
  function tick(): void {
    try {
      context.scheduling.expireOffers();
      if (!dispatching) {
        dispatching = true;
        void context.outboxDispatcher
          .dispatchQueued(10)
          .catch(() => console.warn('SMS worker failed; check the outbox.'))
          .finally(() => {
            dispatching = false;
          });
      }
      if (rollingSlots && Date.now() >= nextRefresh) {
        nextRefresh = Date.now() + 60 * 60_000;
        extendDemoSchedule(context.database);
      }
    } catch {
      console.warn('ClinicLoop maintenance failed; check database availability.');
    }
  }
  tick();
  const timer = setInterval(tick, 2_000);
  timer.unref();
  return () => clearInterval(timer);
}
