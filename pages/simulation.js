// Fictional, in-tab walkthrough only. No storage, network or provider credentials.
function createPagesDemo() {
  const zone = 'Asia/Kolkata';
  const general = 'general_consultation';
  const types = [general, general, 'follow_up', 'follow_up', 'vaccination'];
  const base = new Date(Date.now() + 330 * 60000);
  base.setUTCHours(0, 0, 0, 0);
  const at = (days, minutes = 0) =>
    new Date(base.getTime() + days * 86400000 + (minutes - 330) * 60000).toISOString();
  const slots = Array.from({ length: 50 }, (_, i) => ({
    at: at(1 + Math.floor(i / 5), [570, 630, 690, 840, 900][i % 5]),
    type: types[i % 5],
    status: [0, 1, 2, 4, 5, 8, 14].includes(i) ? 'booked' : 'available',
    ending:
      ['006', '102', '100', null, '101', '103', null, null, '104', null, null, null, null, null, '105'][i] ||
      null,
  }));
  const queue = [general, 'follow_up', 'vaccination', general].map((type, i) => ({
    type,
    start: at(1),
    end: at(11),
    ending: String(7 + i).padStart(3, '0'),
    status: 'waiting',
  }));
  const events = [];
  const rehearsal = { question: '', answer: '', canClaim: false };
  const state = { zone, clinic: 'Tambaram Care Clinic', slots, queue, events, recovered: 0, rehearsal, notice: '' };
  const event = (kind, detail, ending) => {
    events.unshift({ kind, detail, ending, at: new Date().toISOString() });
    events.length = Math.min(events.length, 40);
  };
  for (const slot of slots) if (slot.ending) event('appointment', 'booked', slot.ending);
  let offer, proposal;
  const view = () => ({ ...state, now: new Date().toISOString() });
  function deskCancel(atIso) {
    const slot = slots.find((s) => s.at === atIso && s.status === 'booked');
    if (!slot) {
      state.notice = 'That appointment is no longer booked.';
      return;
    }
    const ending = slot.ending;
    event('appointment', 'cancelled', ending);
    release(slot);
    state.notice = offer
      ? `Cancelled •••${ending}’s visit. The opening is held for •••${offer.person.ending} — simulated SMS sent.`
      : `Cancelled •••${ending}’s visit. No eligible caller is waiting, so the time is open again.`;
  }
  function deskOffer(atIso) {
    const slot = slots.find((s) => s.at === atIso && s.status === 'available');
    if (!slot) {
      state.notice = 'That time is no longer open.';
      return;
    }
    release(slot);
    state.notice = offer
      ? `Opening offered to •••${offer.person.ending} — held for 15 minutes, simulated SMS sent.`
      : 'No eligible waitlisted caller matches this time yet.';
  }
  function deskOfferTo(atIso, ending) {
    // The front desk picks one waiting caller and one specific opening for them.
    if (offer) {
      state.notice = 'An offer is already held. Wait for an answer or for it to expire first.';
      return;
    }
    const slot = slots.find((s) => s.at === atIso && s.status === 'available');
    const person = queue.find((q) => q.ending === ending && q.status === 'waiting');
    if (!slot) {
      state.notice = 'That time is no longer open.';
      return;
    }
    if (!person) {
      state.notice = 'That waitlist entry is no longer waiting.';
      return;
    }
    if (person.type !== slot.type) {
      state.notice = `•••${ending} is waiting for a ${person.type.replaceAll('_', ' ')}. Choose a matching opening.`;
      return;
    }
    Object.assign(slot, { status: 'held', expires: new Date(Date.now() + 900000).toISOString() });
    person.status = 'offered';
    offer = { slot, person };
    rehearsal.canClaim = true;
    event('waitlist_offer', 'simulated', person.ending);
    state.notice = `Opening offered to •••${ending} — held for 15 minutes, simulated SMS sent.`;
  }
  const describe = (slot) =>
    slot.type.replaceAll('_', ' ') +
    ' on ' +
    new Date(slot.at).toLocaleString('en-US', {
      timeZone: zone,
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    }) +
    ' (India time)';
  function release(slot) {
    const person = queue.find((w) => w.type === slot.type && w.status === 'waiting');
    Object.assign(slot, { ending: null, status: 'available', expires: null });
    if (!person) return;
    slot.status = 'held';
    slot.expires = new Date(Date.now() + 900000).toISOString();
    person.status = 'offered';
    offer = { slot, person };
    rehearsal.canClaim = true;
    event('waitlist_offer', 'simulated', person.ending);
  }
  function expire() {
    if (!offer || Date.parse(offer.slot.expires) > Date.now()) return false;
    const { slot, person } = offer;
    queue.splice(queue.indexOf(person), 1);
    event('waitlist', 'expired', person.ending);
    offer = null;
    rehearsal.canClaim = false;
    release(slot);
    rehearsal.answer = offer
      ? 'Offer expired. The next eligible caller has a new offer.'
      : 'Offer expired. The opening is available again.';
    return true;
  }
  function respond({ action, text = '' }) {
    const input = text
      .toLowerCase()
      .trim()
      .replace(/[.!?]+$/, '');
    rehearsal.question = text || (action === 'claim' ? 'Waitlist · simulated SMS' : 'Interrupted');
    if (input === 'repeat' && proposal) return proposal.prompt;
    const pending = proposal;
    proposal = null;
    rehearsal.pending = null;
    if (action === 'interrupt' || input === 'no') return 'No change was made. What would you like instead?';
    if (action === 'claim' && offer) {
      const { slot, person } = offer;
      Object.assign(slot, { status: 'booked', ending: person.ending, expires: null });
      queue.splice(queue.indexOf(person), 1);
      offer = null;
      rehearsal.canClaim = false;
      state.recovered++;
      event('recovered', 'booked', person.ending);
      return 'The held slot is now booked by the waitlisted caller.';
    }
    if (offer) return 'An opening is held. Simulate the SMS reply to complete this example.';
    if (input === 'yes' && pending) {
      if (pending.kind === 'cancel') {
        event('appointment', 'cancelled', '006');
        release(pending.slot);
        return offer
          ? 'Cancelled. The opening is held for the next eligible caller.'
          : 'Cancelled. The slot is available again.';
      }
      Object.assign(pending.slot, { ending: '006', status: 'booked' });
      event('appointment', 'booked', '006');
      return 'Booked: ' + describe(pending.slot) + '.';
    }
    const kind = /^cancel\b/.test(input) ? 'cancel' : /^book\b/.test(input) ? 'book' : null;
    if (!kind)
      return 'The guided tour understands “Cancel my appointment”, “Book a follow-up tomorrow”, “Repeat”, “Yes” and “No”.';
    const type = /follow/.test(input) ? 'follow_up' : /vaccin/.test(input) ? 'vaccination' : general;
    const slot =
      kind === 'cancel'
        ? slots.find((s) => s.ending === '006')
        : slots.find(
            (s) =>
              s.status === 'available' && s.type === type && (!input.includes('tomorrow') || s.at < at(2)),
          );
    if (!slot)
      return kind === 'cancel' ? 'No booking found.' : 'No matching opening. Try another type or date.';
    const prompt = `Please confirm: ${kind} ${describe(slot)}. Say yes or no.`;
    proposal = { kind, slot, prompt };
    rehearsal.pending = kind;
    return prompt;
  }
  return {
    view,
    expire,
    turn(payload) {
      if (!expire()) {
        if (payload.action === 'deskCancel') deskCancel(payload.at);
        else if (payload.action === 'deskOffer') deskOffer(payload.at);
        else if (payload.action === 'deskOfferTo') deskOfferTo(payload.at, payload.ending);
        else {
          state.notice = '';
          rehearsal.answer = respond(payload);
          if (payload.action === 'claim') state.notice = rehearsal.answer;
        }
      }
      return view();
    },
  };
}
