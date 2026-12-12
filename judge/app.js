const $ = (id) => document.getElementById(id);
const url = new URL('session', location.href);
url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
const socket = new WebSocket(url);
const phones = {};
let busy = true,
  recognition;
const speech = window.speechSynthesis;
const Recognizer = window.SpeechRecognition || window.webkitSpeechRecognition;
$('reset').onclick = () => {
  speech?.cancel();
  location.reload();
};
function lock(value) {
  busy = value;
  document.querySelectorAll('.phone button').forEach((b) => (b.disabled = value));
}
function log(id, kind, text) {
  const el = document.createElement('div');
  el.className = kind;
  el.textContent = text;
  const list = phones[id].log;
  list.append(el);
  list.scrollTop = list.scrollHeight;
}
for (const id of ['A', 'B']) {
  const panel = $('phone').content.firstElementChild.cloneNode(true);
  document.querySelector('.grid').insertBefore(panel, document.querySelector('.desk'));
  const find = (s) => panel.querySelector(s);
  find('h2').textContent = `Phone ${id} · ••• ${id === 'A' ? '006' : '007'}`;
  const input = find('form input');
  input.placeholder = 'Type a request or SMS reply';
  input.setAttribute('aria-label', 'Phone ' + id + ' message');
  const aloud = find('label input');
  aloud.disabled = !speech;
  const send = (text, mode = /^yes\s+\S+/i.test(text) && !/^yes\s+please/i.test(text) ? 'sms' : 'voice') => {
    if (!text || busy || socket.readyState !== 1) return;
    speech?.cancel();
    recognition?.abort();
    lock(true);
    $('status').textContent = 'Processing request…';
    log(id, 'out', text);
    socket.send(JSON.stringify({ phone: id, mode, text }));
    input.value = '';
  };
  phones[id] = { log: find('.log'), aloud };
  const presets =
    id === 'A'
      ? {
          'Book tomorrow': 'Book a general consultation tomorrow.',
          'Cancel appointment': 'Cancel my appointment.',
        }
      : {
          'Join waitlist':
            'Waitlist for a general consultation for the next seven days. I consent to SMS offers.',
        };
  for (const [label, text] of Object.entries({ ...presets, Yes: 'Yes', No: 'No', Repeat: 'Repeat' })) {
    const b = document.createElement('button');
    b.textContent = label;
    b.onclick = () => send(text);
    find('.choices').append(b);
  }
  find('form').onsubmit = (e) => {
    e.preventDefault();
    send(input.value.trim());
  };
  find('.stop').onclick = () => send('Interrupt', 'interrupt');
  find('.mic').hidden = !Recognizer;
  find('.mic').onclick = () => {
    speech?.cancel();
    recognition?.abort();
    recognition = new Recognizer();
    recognition.lang = 'en-IN';
    recognition.onstart = () => (find('small').textContent = 'Listening…');
    recognition.onresult = (e) => {
      input.value = e.results[0][0].transcript;
      find('small').textContent = 'Review and send.';
    };
    recognition.onerror = () => (find('small').textContent = 'Microphone unavailable. Type instead.');
    recognition.start();
  };
  log(
    id,
    'in',
    id === 'A'
      ? 'Welcome. How can I help with your appointment?'
      : 'Ask to join the waitlist and opt in to text offers.',
  );
}
lock(true);
socket.onclose = () => {
  lock(true);
  $('status').textContent = 'Disconnected · Start over to reconnect';
};
socket.onmessage = (event) => {
  const s = JSON.parse(event.data);
  lock(false);
  const gemini = s.agent === 'gemini';
  $('status').textContent = gemini ? 'Gemini enabled · SQLite rehearsal' : 'Connected · SQLite rehearsal';
  $('provider').textContent = gemini
    ? 'Requests send text to Gemini and use API quota.'
    : 'Rule-based agent. No Gemini connection.';
  if (s.answer) {
    log(s.phone, 'in', s.answer);
    if (s.mode === 'voice' && phones[s.phone].aloud.checked)
      speech?.speak(new SpeechSynthesisUtterance(s.answer));
  }
  for (const message of s.messages) log(message.phone, 'sms', 'SMS · ' + message.body);
  $('schedule').replaceChildren();
  const format = (date, options) => new Date(date).toLocaleString('en-US', { timeZone: s.zone, ...options });
  $('date').textContent = 'Tomorrow · ' + s.zone;
  for (const [i, slot] of s.slots.entries()) {
    const row = document.createElement('div');
    row.className = 'row ' + slot.status;
    const title = document.createElement('span');
    title.textContent =
      format(slot.at, {
        hour: 'numeric',
        minute: '2-digit',
        ...(i >= 5 ? { month: 'short', day: 'numeric' } : {}),
      }) +
      ' · ' +
      slot.type.replaceAll('_', ' ');
    const state = document.createElement('b');
    state.textContent = slot.ending ? 'Booked · ' + (slot.ending === '006' ? 'A' : 'B') : slot.status;
    if (slot.expires) state.dataset.until = slot.expires;
    row.append(title, state);
    $('schedule').append(row);
  }
  $('count').textContent = s.recovered;
  $('queue').textContent = s.queue.length;
  const guide = s.recovered
    ? [
        'Recovered · Phone B owns the slot',
        'Try sending the same reply again. The recovery count should not increase.',
      ]
    : s.slots.some((slot) => slot.status === 'held')
      ? ['4 · Reply on Phone B', 'Type YES followed by the code shown in the SMS, then press Send.']
      : !s.slots.some((slot) => slot.ending === '006')
        ? ['1 · Book on Phone A', 'Select Book tomorrow, listen to or read the exact time, then select Yes.']
        : !s.queue.length
          ? ['2 · Join on Phone B', 'Select Join waitlist, review the SMS consent, then select Yes on B.']
          : ['3 · Cancel on Phone A', 'Select Cancel appointment, then Yes. Watch for the text on B.'];
  [$('guide').textContent, $('tip').textContent] = guide;
  countdown();
};
function countdown() {
  for (const node of document.querySelectorAll('[data-until]')) {
    const seconds = Math.max(0, Math.ceil((Date.parse(node.dataset.until) - Date.now()) / 1000));
    node.textContent = `Held · ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  }
}
setInterval(countdown, 1000);
