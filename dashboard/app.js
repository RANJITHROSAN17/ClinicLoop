'use strict';
const $ = (id) => document.getElementById(id);
const paths = {
  calendar: 'M5 5h14q2 0 2 2v13H3V7q0-2 2-2ZM3 10h18M8 3v4m8-4v4M8 15l3 2 5-4',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6l4 2',
  users:
    'M14 21v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2M12 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0Zm4-4a4 4 0 0 1 0 8m1 4q5 0 5 6',
  recovery: 'M3 11a9 9 0 1 1 2 7M3 5v6h6m0 2 2 2 5-6',
  clinic: 'M5 21V3h14v18M3 21h18M10 21v-5h4v5M12 6v6M9 9h6',
  phone: 'M4 3h4l2 5-3 2q2 5 7 7l2-3 5 2v4q0 2-3 1C10 20 4 14 3 6q-.5-3 1-3Z',
  wave: 'M2 10v4m4-8v12m4-15v18m4-14v10m4-12v14m4-9v4',
  general_consultation:
    'M4 4v5a5 5 0 0 0 10 0V4M2 4h3m8 0h3M9 14v2a5 5 0 0 0 10 0v-3m2-2a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z',
  vaccination: 'M3 21l4-4m-2-2 10-10 4 4L9 19Zm8-12 8 8m-4-4 4-4M19 1l4 4M9 11l2 2m1-5 2 2',
  sms: 'M3 4h18v13H9l-6 4Zm5 5h8m-8 4h5',
  prev: 'm15 6-6 6 6 6',
  next: 'm9 6 6 6-6 6',
};
const icon = (key) =>
  `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[key] || paths.recovery}"/></svg>`;
const box = (key, color = '') => `<span class="box ${color}">${icon(key)}</span>`;
const escapeText = (value) =>
  String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const label = (s) => escapeText(s[0].toUpperCase() + s.slice(1).replaceAll('_', ' '));
const badge = (s) => `<span class="badge ${s}">${label(s)}</span>`;
const masked = (s) => `<span class="ending">${s ? `••• ${escapeText(s)}` : '—'}</span>`;
const service = (type) =>
  `<span class="service">${box(type, { follow_up: 'blue', vaccination: 'purple' }[type])}${label(type)}</span>`;
const wave = $('wave');
for (let j = 0; j < 19; j++) {
  const curve = Array.from({ length: 201 }, (_, i) => {
    const x = i * 2,
      k = j / 18;
    const y =
      45 +
      (7 + 31 * Math.sin((i * Math.PI) / 200) ** 2) *
        Math.sin(i * 0.092 + k * 2.6) *
        Math.cos(i * 0.038 - k * 1.5);
    return `${i ? 'L' : 'M'}${x},${y.toFixed(2)}`;
  }).join('');
  wave.insertAdjacentHTML(
    'beforeend',
    `<path d="${curve}" fill="none" stroke="${j < 9 ? '#4ce7c0' : '#78dbff'}" stroke-opacity="${0.24 + j * 0.024}" stroke-width="1.1"/>`,
  );
}
let data,
  practiceSocket,
  initialData,
  recognition,
  busy = false,
  selected = '',
  offset = 0;
const fmt = (date, options) => new Date(date).toLocaleString('en-US', { timeZone: data.zone, ...options });
const time = (date) => fmt(date, { hour: 'numeric', minute: '2-digit' });
const day = (date) => fmt(date, { month: 'short', day: 'numeric', year: 'numeric' });
const tabs = {
  overview: 'Today at the clinic',
  waitlist: 'Waitlist',
};
const page = () => (Object.hasOwn(tabs, location.hash.slice(1)) ? location.hash.slice(1) : 'overview');

function render() {
  if (!data) return;
  const tab = page(),
    demo = data.rehearsal;
  const step = demo?.pending ? 1 : demo?.canClaim ? 2 : !demo?.answer ? 0 : 3;
  const actions = [
    'Start guided call',
    demo?.pending === 'cancel' ? 'Confirm cancellation' : 'Confirm change',
    'Send simulated SMS reply',
    'Reset tour',
  ];
  const view = data;
  const { slots, queue, events } = view;
  $('title').textContent = tabs[tab];
  document.querySelectorAll('nav a').forEach((a) => a.classList.toggle('active', a.hash === '#' + tab));
  $('clinic').innerHTML = box('clinic') + escapeText(data.clinic);
  $('meta').innerHTML =
    icon('calendar') + fmt(view.now, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  $('mode').textContent = demo
    ? 'Guided tour'
    : `${data.agent === 'mock' ? 'Rule-based agent' : 'AI: ' + data.agent} · SMS: ${data.sms === 'twilio' ? 'Live · Twilio' : 'Simulated'}`;
  $('demo').hidden = !demo;
  $('demo').innerHTML = icon(step === 0 ? 'phone' : step === 2 ? 'sms' : 'recovery') + actions[step];
  $('metrics').innerHTML = [
    ['calendar', '', 'Booked slots', slots.filter((s) => s.status === 'booked').length],
    ['clock', 'blue', 'Open slots', slots.filter((s) => s.status === 'available').length],
    ['users', 'purple', 'On waitlist', queue.length],
    ['recovery', 'amber', 'Slots recovered', view.recovered],
  ]
    .map(
      ([key, color, name, count]) =>
        `<div class="metric">${box(key, color)}<div><small>${name}</small><b>${count}</b></div></div>`,
    )
    .join('');
  const held = slots.filter((s) => s.status === 'held');
  const offeredNow = queue.filter((q) => q.status === 'offered');
  const notices = [];
  if (view.notice) notices.push(`<div class="desk-note">${escapeText(view.notice)}</div>`);
  for (const s of held)
    notices.push(
      `<div class="desk-hold">Opening at ${time(s.at)} is held for ${offeredNow.length ? '••• ' + escapeText(offeredNow[0].ending) : 'a waitlisted caller'}${s.expires ? ` — <b data-until="${s.expires}"></b>` : ''}</div>`,
    );
  $('attention').innerHTML = notices.join('');
  $('attention').hidden = !notices.length;
  document.querySelector('.layout').classList.toggle('single', tab !== 'overview');
  $('schedule').hidden = tab !== 'overview';
  $('waitlist').hidden = tab !== 'waitlist';
  document.querySelector('.voice').hidden = tab !== 'overview';
  $('activity').hidden = tab !== 'overview';
  const days = [...new Set(slots.map((s) => day(s.at)))];
  if (!days.includes(selected)) selected = days[0];
  offset = Math.max(0, Math.floor(days.indexOf(selected) / 7) * 7);
  const arrow = (key, disabled) =>
    `<button type="button" class="arrow" aria-label="${key === 'prev' ? 'Previous' : 'Next'} dates" data-step="${key === 'prev' ? -7 : 7}" ${disabled ? 'disabled' : ''}>${icon(key)}</button>`;
  $('dates').innerHTML =
    arrow('prev', offset === 0) +
    days
      .slice(offset, offset + 7)
      .map((d) => {
        const date = slots.find((s) => day(s.at) === d).at;
        return `<button type="button" aria-label="${d}" class="${selected === d ? 'chosen' : ''}" data-day="${d}">${fmt(date, { weekday: 'short' })}<b>${fmt(date, { day: 'numeric' })}</b></button>`;
      })
      .join('') +
    arrow('next', offset + 7 >= days.length);
  const filter = $('filter').value.toLowerCase();
  const rows = slots.filter((s) => day(s.at) === selected && (!filter || s.status === filter));
  const deskAction = (s) => {
    if (!window.pagesDemo) return '';
    if (s.status === 'booked')
      return `<button type="button" class="row-action danger" data-desk-cancel="${s.at}">Cancel visit</button>`;
    if (s.status === 'available')
      return `<button type="button" class="row-action" data-desk-offer="${s.at}">Offer to first in line</button>`;
    return '';
  };
  $('rows').innerHTML =
    `<div class="row heading"><span>Time</span><span>Appointment</span><span class="ending">Caller</span><span>Status</span></div>` +
    (rows
      .map(
        (s) =>
          `<div class="row ${step && (s.status === 'held' || s.ending === '006' || (view.recovered && s.ending === '007')) ? 'highlight' : ''}"><span>${time(s.at)}</span>${service(s.type)}${masked(s.ending)}<div>${badge(s.status)}${s.expires ? `<em data-until="${s.expires}"></em>` : ''}${deskAction(s)}</div></div>`,
      )
      .join('') || '<div class="empty">No matching appointments.</div>');
  $('summary').textContent = `${selected || 'No upcoming dates'} · ${rows.length} slots · ${data.zone}`;
  const term = ($('waitlistSearch').value || '').trim().toLowerCase();
  const digits = term.replace(/\D/g, '');
  const shownQueue = queue.filter(
    (w) =>
      !term ||
      (digits && w.ending.includes(digits)) ||
      w.type.replaceAll('_', ' ').includes(term) ||
      w.status.includes(term),
  );
  const offerControls = (w) => {
    if (!window.pagesDemo || w.status !== 'waiting') return '';
    const options = slots.filter((s) => s.status === 'available' && s.type === w.type);
    if (!options.length)
      return '<div class="queue-offer"><em>No open times for this visit type yet.</em></div>';
    return `<div class="queue-offer"><select data-slot-for="${w.ending}" aria-label="Choose an opening for •••${w.ending}">${options.map((s) => `<option value="${s.at}">${time(s.at)} · ${day(s.at)}</option>`).join('')}</select><button type="button" class="row-action" data-offer-send="${w.ending}">Send offer</button></div>`;
  };
  $('queue').innerHTML =
    '<div class="row heading"><span class="ending">Caller</span><span>Appointment</span><span>Window</span><span>Status</span></div>' +
    (shownQueue
      .map(
        (w) =>
          `<div class="row">${masked(w.ending)}${service(w.type)}<span>${day(w.start)} – ${day(w.end)}</span><div>${badge(w.status)}${offerControls(w)}</div></div>`,
      )
      .join('') ||
      `<div class="empty">${queue.length ? 'No waitlist entries match this search.' : 'No waiting callers.'}</div>`);
  $('voiceLabel').innerHTML = icon('wave') + 'Voice agent';
  const latest = events.find((e) => e.kind === 'call');
  $('voiceStatus').textContent = demo
    ? ['Ready', 'Read-back', 'Offer held', view.recovered ? 'Recovered' : 'Ready'][step]
    : latest
      ? label(latest.detail)
      : 'Standby';
  const info = demo
    ? demo.answer
      ? [demo.question, demo.answer]
      : [
          'Cancellation walkthrough',
          'Start a guided call: release a booked slot and watch it offered to the next person on the waitlist.',
        ]
    : [
        'ConversationRelay',
        `Agent: ${data.agent} · Messaging: ${data.sms}${data.lastTurnMs != null ? ` · Server turn: ${data.lastTurnMs} ms` : ''}`,
      ];
  $('voiceInfo').innerHTML =
    `<strong>${escapeText(info[0])}</strong><br>${escapeText(info[1])}` +
    (step ? `<br><button id="continue">${actions[step]} →</button>` : '') +
    (demo
      ? ` <button id="try">${$('practice').hidden ? 'Try your own request' : 'Hide controls'}</button>`
      : '');
  const titles = {
    appointment: 'Appointment',
    waitlist: 'Waitlist entry',
    appointment_confirmation: 'Appointment confirmation',
    appointment_cancellation: 'Cancellation notice',
    waitlist_offer: 'Waitlist offer',
    waitlist_accepted: 'Claim confirmation',
    recovered: 'Slot recovered',
    moved: 'Visit moved earlier',
    call: 'Voice call',
  };
  $('events').innerHTML =
    events
      .slice(0, tab === 'activity' ? 40 : 4)
      .map(
        (e) =>
          `<div class="event">${box({ call: 'phone', appointment: 'calendar', waitlist: 'users', recovered: 'recovery' }[e.kind] || 'sms', e.kind === 'appointment_cancellation' ? 'amber' : e.kind === 'waitlist_offer' ? 'purple' : e.kind === 'appointment' ? 'blue' : '')}<div><b>${titles[e.kind]}</b><span>${['call', 'recovered', 'moved', 'appointment', 'waitlist'].includes(e.kind) ? '' : 'SMS · '}${label(e.detail)}${e.ending ? ' · ••• ' + escapeText(e.ending) : ''}</span></div><time>${time(e.at)}</time></div>`,
      )
      .join('') || '<div class="empty">Waiting for the first call.</div>';
  $('update').textContent = demo
    ? 'Guided tour · Fictional clinic · No calls or SMS sent'
    : `Moved earlier: ${view.moved} · ${view.minutesEarlier} minutes earlier in total · Last synced ${time(view.now)} · Refreshes every 2s`;
  countdown();
}
function countdown() {
  document.querySelectorAll('[data-until]').forEach((node) => {
    const secs = Math.max(0, Math.ceil((Date.parse(node.dataset.until) - Date.now()) / 1000));
    node.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')} left`;
  });
}
function resetPractice() {
  window.speechSynthesis?.cancel();
  recognition?.abort();
  const previous = practiceSocket;
  practiceSocket = null;
  previous?.close();
  busy = false;
  if (window.pagesDemo) window.pagesDemo = createPagesDemo();
  data = window.pagesDemo?.view() ?? initialData;
  selected = '';
  $('utterance').value = '';
  $('speechStatus').textContent = '';
  $('practice').hidden = true;
  render();
}
function practice(payload) {
  if (busy) return;
  window.speechSynthesis?.cancel();
  location.hash = 'overview';
  $('filter').value = '';
  selected = '';
  busy = true;
  if (window.pagesDemo) {
    showReply(window.pagesDemo.turn(payload), payload);
    return;
  }
  if (practiceSocket?.readyState === WebSocket.OPEN) {
    practiceSocket.send(JSON.stringify(payload));
    return;
  }
  const url = new URL('practice', location.href);
  url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = (practiceSocket = new WebSocket(url));
  let ready = false;
  socket.onmessage = (e) => {
    if (socket !== practiceSocket) return;
    if (!ready) {
      ready = true;
      socket.send(JSON.stringify(payload));
      return;
    }
    showReply(JSON.parse(e.data), payload);
  };
  socket.onclose = () => {
    if (socket === practiceSocket) {
      resetPractice();
      $('voiceInfo').textContent = 'Guided tour ended. Start a new one to continue.';
    }
  };
}
function showReply(snapshot, payload) {
  data = snapshot;
  busy = false;
  render();
  if ($('aloud').checked && window.speechSynthesis && payload.action !== 'interrupt' && !String(payload.action).startsWith('desk')) {
    const utterance = new SpeechSynthesisUtterance(data.rehearsal.answer);
    utterance.lang = 'en-IN';
    speechSynthesis.speak(utterance);
  }
}
function advance() {
  const demo = data.rehearsal;
  if (demo.pending) practice({ text: 'Yes.' });
  else if (demo.canClaim) practice({ action: 'claim' });
  else if (!demo.answer) practice({ text: 'Cancel my appointment.' });
  else resetPractice();
}
$('demo').onclick = advance;
$('voiceInfo').onclick = (e) => {
  if (e.target.id === 'continue') advance();
  if (e.target.id === 'try') {
    $('practice').hidden = !$('practice').hidden;
    render();
    if (!$('practice').hidden) $('utterance').focus();
  }
};
$('practice').onsubmit = (e) => {
  e.preventDefault();
  const text = $('utterance').value.trim();
  if (text && !busy) {
    practice({ text });
    $('utterance').value = '';
  }
};
$('stopVoice').onclick = () => {
  recognition?.abort();
  practice({ action: 'interrupt' });
};
const Recognizer = window.SpeechRecognition || window.webkitSpeechRecognition;
$('mic').hidden = !Recognizer;
$('aloud').disabled = !window.speechSynthesis;
$('aloud').onchange = () => window.speechSynthesis?.cancel();
$('mic').onclick = () => {
  window.speechSynthesis?.cancel();
  recognition = new Recognizer();
  recognition.lang = 'en-IN';
  recognition.onstart = () => {
    $('mic').disabled = true;
    $('speechStatus').textContent = 'Listening…';
  };
  recognition.onresult = (e) => {
    $('utterance').value = e.results[0][0].transcript;
    $('speechStatus').textContent = 'Check the text, then press Send.';
  };
  recognition.onerror = () => {
    $('speechStatus').textContent = 'Microphone unavailable. Type a request instead.';
  };
  recognition.onend = () => {
    $('mic').disabled = false;
  };
  try {
    recognition.start();
  } catch {
    recognition.onerror();
  }
};
$('filter').onchange = render;
$('dates').onclick = (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  if (btn.dataset.day) selected = btn.dataset.day;
  else {
    offset += Number(btn.dataset.step);
    const slots = data.slots;
    selected = [...new Set(slots.map((s) => day(s.at)))][offset];
  }
  render();
};
$('waitlistSearch').oninput = render;
$('queue').onclick = (e) => {
  const btn = e.target.closest('button');
  if (!btn || !window.pagesDemo || !btn.dataset.offerSend) return;
  const ending = btn.dataset.offerSend;
  const select = $('queue').querySelector(`[data-slot-for="${ending}"]`);
  if (select && select.value) practice({ action: 'deskOfferTo', at: select.value, ending });
};
$('rows').onclick = (e) => {
  const btn = e.target.closest('button');
  if (!btn || !window.pagesDemo) return;
  if (btn.dataset.deskCancel) practice({ action: 'deskCancel', at: btn.dataset.deskCancel });
  else if (btn.dataset.deskOffer) practice({ action: 'deskOffer', at: btn.dataset.deskOffer });
};
window.addEventListener('hashchange', () => {
  render();
  window.scrollTo(0, 0);
});
async function refresh() {
  try {
    const response = await fetch('data');
    if (!response.ok) throw new Error();
    data = await response.json();
    if (data.rehearsal) initialData = data;
    render();
    $('error').hidden = true;
  } catch {
    $('error').hidden = false;
  }
  if (!data?.rehearsal) setTimeout(refresh, 2000);
}
if (window.pagesDemo) {
  data = window.pagesDemo.view();
  $('privacy').textContent =
    'Guided tour: try “Cancel my appointment” or “Book a follow-up tomorrow”. Fictional clinic data. Browser speech may be processed online.';
  render();
  $('demo').focus();
} else {
  refresh();
}
setInterval(() => {
  if (window.pagesDemo?.expire()) render();
  countdown();
}, 1000);
