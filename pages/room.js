// GitHub Pages has no backend. Only fictional, in-memory data lives in this tab.
// The Node rehearsal serves a transport flag instead of this script.
function createBrowserRoom(chain = false, patient = false) {
  const zone = 'Asia/Kolkata';
  const base = new Date(Date.now() + 330 * 60000);
  base.setUTCHours(0, 0, 0, 0);
  const starts = [570, 630, 690, 840, 900];
  const types = ['general_consultation', 'general_consultation', 'follow_up', 'follow_up', 'vaccination'];
  const endings = { A: '006', B: '007', C: '008' };
  const slots = Array.from({ length: 10 }, (_, i) => ({
    at: new Date(+base + (i < 5 ? 1 : 2) * 86400000 + (starts[i % 5] - 330) * 60000).toISOString(),
    type: types[i % 5],
    status: 'available',
    ending: null,
    expires: null,
  }));
  const queue = [],
    pending = {},
    messages = [];
  let moved = 0,
    recovered = 0,
    minutesEarlier = 0,
    offer;
  const format = (s) =>
    new Date(s.at).toLocaleString('en-US', {
      timeZone: zone,
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
    });
  const describe = (s) => s.type.replaceAll('_', ' ') + ' · ' + format(s) + ' IST';
  const booked = (id) => slots.filter((s) => s.ending === endings[id]);
  const entry = (id) => queue.find((q) => q.ending === endings[id]);
  const assign = (s, id) =>
    Object.assign(s, { ending: id ? endings[id] : null, status: id ? 'booked' : 'available', expires: null });
  const join = (id, type) => queue.push({ ending: endings[id], type, status: 'waiting', phone: id });
  if (chain) {
    assign(slots[0], 'A');
    assign(slots[5], 'B');
    join('B', types[0]);
    join('C', types[0]);
  }
  function release(slot, skip) {
    assign(slot);
    if (offer) return;
    for (const q of queue) {
      if (q.phone === skip || q.type !== slot.type || q.skipped === slot.at) continue;
      const existing = booked(q.phone).filter((s) => s.type === slot.type);
      const original = existing[0];
      if (existing.length > 1 || (original && original.at <= slot.at)) continue;
      const code = crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8, '0').toUpperCase();
      const command = original ? 'MOVE' : 'YES';
      offer = { slot, q, original, code, command };
      q.status = 'offered';
      slot.status = 'held';
      slot.expires = new Date(Date.now() + 900000).toISOString();
      messages.push({
        phone: q.phone,
        body: `${original ? 'Move from ' + format(original) + ' to' : 'Opening:'} ${describe(slot)}. Reply ${command} ${code} within 15 minutes or PASS ${code} to skip.`,
      });
      break;
    }
  }
  function remove(q) {
    queue.splice(queue.indexOf(q), 1);
  }
  function expire() {
    if (!offer || Date.parse(offer.slot.expires) > Date.now()) return false;
    const { slot, q } = offer;
    remove(q);
    offer = null;
    release(slot, q.phone);
    return true;
  }
  function claim(id, text) {
    if (!offer || offer.q.phone !== id) return 'Claim rejected. Check the phone and active offer.';
    const { slot, q, original, command, code } = offer;
    if (text === 'PASS ' + code) {
      offer = null;
      q.status = 'waiting';
      q.skipped = slot.at;
      release(slot, id);
      return 'Opening skipped. You’re still on the waitlist.';
    }
    if (text !== command + ' ' + code) return 'Claim rejected. Use the exact reply on the receiving phone.';
    offer = null;
    remove(q);
    assign(slot, id);
    if (original) {
      moved++;
      minutesEarlier += (Date.parse(original.at) - Date.parse(slot.at)) / 60000;
      release(original, id);
    } else recovered++;
    messages.push({
      phone: id,
      body: (original ? 'Moved earlier: ' : 'Appointment confirmed: ') + describe(slot) + '. Tambaram Care Clinic.',
    });
    return 'Confirmed: ' + describe(slot) + '.';
  }
  function respond(id, mode, text) {
    const input = text
      .trim()
      .toLowerCase()
      .replace(/[.!?]+$/, '');
    const prev = pending[id];
    delete pending[id];
    if (mode === 'sms') return claim(id, input.toUpperCase());
    if (mode === 'interrupt' || /^(no|no thanks|never mind|stop)$/.test(input)) return 'No change was made.';
    const current = booked(id)[0],
      q = entry(id);
    if (input === 'repeat' && prev) {
      pending[id] = prev;
      return prev.prompt;
    }
    if (/^(yes|yes please|confirm)$/.test(input)) {
      if (
        !prev ||
        prev.until <= Date.now() ||
        current !== prev.current ||
        q !== prev.q ||
        prev.hold !== (q && offer?.q === q ? offer : null) ||
        (prev.next && prev.next.status !== 'available')
      )
        return 'No change made. Please ask again for a fresh confirmation.';
      if (prev.action === 'join') {
        join(id, prev.type);
        return 'You’re on the simulated SMS waitlist. Booked visits stay in place.';
      }
      if (prev.action === 'leave') {
        remove(q);
        if (offer?.q === q) {
          const slot = offer.slot;
          offer = null;
          release(slot, id);
        }
        return 'You left the waitlist. Booked visits are unchanged.';
      }
      if (current) release(current, id);
      if (!prev.next) return 'Your appointment is cancelled. Thanks for letting us know.';
      assign(prev.next, id);
      messages.push({
        phone: id,
        body: 'Appointment confirmed: ' + describe(prev.next) + '. Tambaram Care Clinic.',
      });
      return 'Confirmed: ' + describe(prev.next) + '.';
    }
    function stage(action, details, next, type) {
      const prompt = 'Please confirm: ' + details + '. Say yes or no.';
      pending[id] = {
        action,
        current,
        q,
        hold: q && offer?.q === q ? offer : null,
        next,
        type,
        prompt,
        until: Date.now() + 120000,
      };
      return prompt;
    }
    if (/\b(dont|don't|do not|not|never)\b/.test(input))
      return 'No change made. Choose a time or check your schedule.';
    if (/check my|am i|when is|what time is|did my booking|my schedule|do i have/.test(input))
      return (
        (current ? 'Your next appointment is ' + describe(current) + '.' : 'No upcoming appointment.') +
        (q?.status === 'offered'
          ? ' You also have a temporary offer. Check your simulated SMS.'
          : q
            ? ' You’re on the waitlist.'
            : '')
      );
    const type = /vaccin/.test(input) ? types[4] : /follow[ -]?up/.test(input) ? types[2] : types[0];
    if (/wait ?list|waiting list/.test(input)) {
      if (/leave|remove|off the|withdraw|cancel/.test(input))
        return q
          ? stage('leave', 'leave the waitlist and release any current offer, keeping your booked visit')
          : 'You’re not on a waitlist.';
      if (q) return 'You already have a waitlist request.';
      return stage(
        'join',
        `join the ${type.replaceAll('_', ' ')} waitlist for the next two days and agree to simulated SMS offers`,
        null,
        type,
      );
    }
    if (q && offer?.q === q)
      return 'You have an active offer. Use its SMS reply or leave the waitlist first.';
    if (/\bcancel\b/.test(input) && /\b(move|change|reschedule|book)\b/.test(input))
      return 'Please choose one action: reschedule or cancel.';
    if (/\bcancel\b/.test(input))
      return current
        ? stage('cancel', 'cancel your ' + describe(current))
        : 'There’s no appointment to cancel.';
    const moving = /\b(move|reschedule|change)\b/.test(input);
    const booking = /\b(book|reserve|schedule)\b/.test(input);
    if (!moving && !booking && !/available|availability|opening|slots|appointment/.test(input))
      return 'Try “Book a consultation tomorrow”, “Check my schedule” or choose a time from the list.';
    if (moving && !current) return 'There’s no appointment to move. Choose an opening to book.';
    if (booking && !moving && current)
      return 'You already have a visit. Choose another time to reschedule it.';
    const day = /day after tomorrow/.test(input) ? 2 : input.includes('tomorrow') ? 1 : 0;
    if (/today|next week|monday|tuesday|wednesday|thursday|friday|saturday|sunday/.test(input))
      return 'This preview offers tomorrow and the day after. Choose a time from the list.';
    const time = input.match(/\b(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*([ap])\.?m\b/);
    const minute = time
      ? ((Number(time[1]) % 12) + (time[3] === 'p' ? 12 : 0)) * 60 + Number(time[2] || 0)
      : null;
    const options = slots.filter((s, i) => {
      const start = starts[i % 5];
      return (
        s.status === 'available' &&
        s.type === (moving ? current.type : type) &&
        (!day || day === (i < 5 ? 1 : 2)) &&
        (!input.includes('morning') || start < 720) &&
        (!input.includes('afternoon') || start >= 720) &&
        (minute === null ||
          (/leave by|finish by|be done by/.test(input) ? start + 30 <= minute : start === minute))
      );
    });
    if (!options.length) return 'No matching times. Try another day or join the waitlist.';
    if (!booking && !moving)
      return 'Available: ' + options.slice(0, 2).map(describe).join(' or ') + '. Choose a time to book.';
    return stage(
      'book',
      (moving ? 'move from ' + format(current) + ' to ' : 'book ') + describe(options[0]),
      options[0],
    );
  }
  const view = () => ({
    slots: patient ? slots : slots.filter((s, i) => i < (chain ? 6 : 5) || s.status !== 'available'),
    queue,
    zone,
    recovered,
    moved,
    minutesEarlier,
    agent: 'browser',
    messages: messages.splice(0),
  });
  return {
    view,
    expire,
    turn({ phone, mode, text }) {
      expire();
      const answer = respond(phone, mode, text);
      return { ...view(), phone, mode, answer, pending: !!pending[phone] };
    },
  };
}
