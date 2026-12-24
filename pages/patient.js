const $ = (id) => document.getElementById(id);
const socket = connectPreview(false, true);
const speech = window.speechSynthesis,
  Recognizer = window.SpeechRecognition || window.webkitSpeechRecognition;
let voice = false,
  recognition,
  busy = true,
  state,
  day = 0,
  visit,
  waiting,
  lastType;
if (window.nodeRoom) {
  $('chain').href = '/?chain=1';
  $('launch').href = '/staff.html';
  for (const id of ['launch2', 'launch3']) if ($(id)) $(id).href = '/staff.html';
  // The live Twilio browser call is served by the clinic server only.
  if ($('callCta')) {
    $('callCta').hidden = false;
    $('callNote').hidden = true;
  }
  if ($('callCta2')) $('callCta2').hidden = false;
}
const clock = (slot, opts = { hour: 'numeric', minute: '2-digit' }) =>
  new Date(slot.at).toLocaleString('en-US', { timeZone: state.zone, ...opts });
const date = (slot) => clock(slot, { weekday: 'short', month: 'short', day: 'numeric' });
const name = (type) => (type === 'follow_up' ? 'follow-up' : type.replaceAll('_', ' '));
const button = (parent, label, action) => {
  const b = document.createElement('button');
  b.textContent = label;
  b.onclick = action;
  $(parent).append(b);
  return b;
};
function bubble(text, me = false) {
  const el = document.createElement('div');
  el.textContent = text;
  if (me) el.className = 'me';
  $('log').append(el);
  $('log').scrollTop = $('log').scrollHeight;
  if (voice && !me && speech) {
    speech.cancel();
    const reply = new SpeechSynthesisUtterance(text);
    reply.lang = 'en-IN';
    speech.speak(reply);
  }
}
function smsBubble(body) {
  // An SMS arriving on the caller's phone: show it and offer one-tap sender-bound replies.
  const el = document.createElement('div');
  el.className = 'sms';
  el.textContent = 'SMS · ' + body;
  const offer = body.match(/Reply (MOVE|YES) ([A-F0-9]{8})/);
  if (offer) {
    for (const command of [offer[1], 'PASS']) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = command === 'PASS' ? 'PASS — skip this time' : command + ' — take the opening';
      b.onclick = () => send(command + ' ' + offer[2], 'sms');
      el.append(document.createElement('br'), b);
    }
  }
  $('log').append(el);
  $('log').scrollTop = $('log').scrollHeight;
}
function lock(value) {
  busy = value;
  document.querySelectorAll('main button:not(#reset),select,input').forEach((b) => (b.disabled = value));
  $('send').setAttribute('aria-busy', String(value));
}
function send(text, mode = 'voice') {
  if (!text.trim() || busy || socket.readyState !== 1) return;
  stopAudio();
  bubble(text, true);
  lock(true);
  $('agent').textContent = 'Checking…';
  $('message').value = '';
  socket.send(JSON.stringify({ phone: 'A', mode, text }));
}
function focusChat() {
  if (innerWidth <= 830) document.querySelector('.assistant').scrollIntoView({ block: 'start' });
}
function guideToPicker() {
  // Make the time picker the obvious next step instead of silently scrolling to it.
  const picker = document.querySelector('.picker');
  picker.classList.add('attention');
  setTimeout(() => picker.classList.remove('attention'), 4000);
  bubble(
    visit
      ? 'Of course. Pick a new time under “Choose a new time” and I’ll confirm the move before anything changes.'
      : 'Here are the open times. Pick one and I’ll confirm before booking.',
  );
  if (innerWidth <= 830) picker.scrollIntoView({ block: 'center' });
  $('days').firstChild?.focus();
}
function renderPicker() {
  for (const id of ['days', 'times']) $(id).replaceChildren();
  for (let d = 0; d < 2; d++)
    button('days', (d ? '' : 'Tomorrow · ') + date(state.slots[d * 5]), () => {
      day = d;
      renderPicker();
    }).setAttribute('aria-pressed', String(day === d));
  const slots = state.slots
    .slice(day * 5, day * 5 + 5)
    .filter((s) => s.type === $('type').value && s.status === 'available');
  if (!slots.length) $('times').textContent = 'No times left. Try another day.';
  for (const slot of slots)
    button('times', clock(slot), () => {
      const action = visit ? 'Reschedule my' : 'Book a';
      send(`${action} ${name(slot.type)} ${day ? 'the day after tomorrow' : 'tomorrow'} at ${clock(slot)}.`);
      focusChat();
    });
  $('wait').textContent = waiting ? 'Leave waitlist' : 'Join the SMS waitlist →';
}
function render() {
  visit = state.slots.find((s) => s.ending === '006');
  waiting = state.queue.find((q) => q.ending === '006');
  const offered = waiting && waiting.status === 'offered';
  $('badge').textContent = visit ? 'Booked' : offered ? 'Offer held' : waiting ? 'Waitlisted' : 'No booking';
  $('badge').classList.toggle('offer-held', !!offered && !visit);
  $('visit').replaceChildren();
  $('manage').replaceChildren();
  if (visit) {
    const title = document.createElement('b');
    title.textContent = date(visit) + ' · ' + clock(visit);
    $('visit').append(title, $('type').querySelector(`[value="${visit.type}"]`).textContent);
    for (const extra of state.slots.filter((s) => s !== visit && s.ending === '006')) {
      const row = document.createElement('div');
      row.textContent = date(extra) + ' · ' + clock(extra) + ' · ' + name(extra.type);
      $('visit').append(row);
    }
    $('type').value = visit.type;
    lastType = visit.type;
    button('manage', 'Reschedule', guideToPicker);
    button('manage', 'Cancel visit', () => {
      send('Cancel my appointment.');
      focusChat();
    });
  } else {
    $('visit').textContent = 'Your confirmed appointment will appear here.';
    const again = lastType && $('type').querySelector(`[value="${lastType}"]`).textContent;
    button('manage', again ? 'Book again · ' + again : 'Book a visit', () => {
      if (lastType) $('type').value = lastType;
      guideToPicker();
    });
  }
  if (waiting) {
    if (offered) {
      const held = state.slots.find((s) => s.status === 'held');
      const banner = document.createElement('div');
      banner.className = 'offer-banner';
      banner.textContent =
        'An opening is held for you' + (held ? ' — ' + date(held) + ' · ' + clock(held) : '') + '.';
      const note = document.createElement('span');
      note.textContent = 'Reply to the text message to confirm, or it passes to the next patient. ';
      const timer = document.createElement('b');
      if (held?.expires) timer.dataset.until = held.expires;
      banner.append(note, timer);
      $('visit').append(banner);
    } else {
      const position =
        state.queue.filter((q) => q.type === waiting.type && q.status === 'waiting').findIndex((q) => q.ending === '006') + 1;
      $('visit').append(
        ' · Waiting for ' + name(waiting.type) + (position > 0 ? ' — you’re #' + position + ' in line' : ''),
      );
    }
  }
  countdown();
  $('type').disabled = !!visit;
  document.querySelector('.picker h2').textContent = visit ? 'Choose a new time' : 'Find a time';
  renderPicker();
  $('choices').replaceChildren();
  const choices = state.pending
    ? { 'Yes, confirm': 'Yes', 'No, keep as is': 'No', Repeat: 'Repeat' }
    : {
        'Check schedule': 'Check my schedule.',
        ...(visit ? { 'Cancel visit': 'Cancel my appointment.' } : { 'Book tomorrow': null }),
      };
  for (const [label, text] of Object.entries(choices))
    button('choices', label, () => send(text ?? `Book a ${name($('type').value)} tomorrow.`));
  button('choices', visit ? 'Move visit' : 'Browse times', guideToPicker);
}
$('type').onchange = renderPicker;
function countdown() {
  for (const node of document.querySelectorAll('[data-until]')) {
    const seconds = Math.max(0, Math.ceil((Date.parse(node.dataset.until) - Date.now()) / 1000));
    node.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')} left`;
  }
}
setInterval(countdown, 1000);
$('wait').onclick = () => {
  send(
    waiting
      ? 'Leave the waitlist.'
      : `Waitlist for a ${name($('type').value)} for the next ${state.agent === 'browser' ? 'two' : 'seven'} days. I consent to SMS offers.`,
  );
  focusChat();
};
document.querySelector('form').onsubmit = (e) => {
  e.preventDefault();
  send($('message').value);
};
function stopAudio() {
  speech?.cancel();
  recognition?.abort();
  recognition = null;
  $('notice').textContent = '';
}
$('reset').onclick = () => {
  stopAudio();
  location.reload();
};
window.addEventListener('pagehide', stopAudio);
$('voice').onclick = () => {
  stopAudio();
  voice = !voice;
  $('voice').setAttribute('aria-pressed', String(voice));
  $('voice').querySelector('span').textContent = voice ? 'End voice' : 'Voice mode';
  $('speech').hidden = !voice;
  if (!voice) return;
  $('notice').textContent = '';
  $('mic').hidden = !Recognizer;
  $('notice').textContent = Recognizer
    ? 'Browser voice, not a call. Tap Speak, review and send. Speech may be processed online.'
    : 'Microphone recognition unavailable. Type instead.';
  if (!speech) $('notice').textContent += ' Spoken replies unavailable.';
  if (speech) speech.speak(new SpeechSynthesisUtterance('How can I help with your visit?'));
};
$('interrupt').onclick = () => send('Interrupt', 'interrupt');
$('mic').onclick = () => {
  stopAudio();
  const mic = new Recognizer();
  recognition = mic;
  mic.lang = 'en-IN';
  $('notice').textContent = 'Listening…';
  mic.onresult = (e) => {
    if (mic !== recognition) return;
    $('message').value = e.results[0][0].transcript;
    $('notice').textContent = 'Review your words, then send.';
  };
  mic.onerror = () => {
    if (mic === recognition)
      $('notice').textContent = 'Could not hear you. Check microphone access or type instead.';
  };
  mic.onend = () => {
    if (mic === recognition && $('notice').textContent === 'Listening…')
      $('notice').textContent = 'Try again or type instead.';
  };
  try {
    mic.start();
  } catch {
    mic.onerror();
  }
};
lock(true);
socket.onmessage = (e) => {
  state = JSON.parse(e.data);
  lock(false);
  $('agent').textContent =
    state.agent === 'gemini'
      ? 'Gemini · Uses API quota'
      : state.agent === 'browser'
        ? 'Online · Ready to help'
        : 'Connected · SQLite schedule';
  if (state.agent === 'gemini')
    $('privacy').textContent =
      'Messages may be sent to Gemini. Fictional details only. No real bookings or texts.';
  if (!$('log').children.length)
    bubble('Hi! I can help you book, move or cancel a visit. What works for you?');
  if (state.answer) bubble(state.answer);
  for (const message of state.messages ?? []) smsBubble(message.body);
  render();
};
socket.onclose = () => {
  stopAudio();
  lock(true);
  $('agent').textContent = 'Disconnected';
  bubble('This session has ended. Select Start over to reconnect.');
};
