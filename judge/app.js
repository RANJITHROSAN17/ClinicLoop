const $ = (id) => document.getElementById(id);
const url = new URL('session', location.href);
url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
const chain = new URLSearchParams(location.search).get('chain') === '1';
const names = { '006': 'A', '007': 'B', '008': 'C' };
if (chain) {
  url.search = '?chain=1';
  document.body.classList.add('chain');
  document.querySelector('h1').textContent = 'One cancellation. Two patients helped.';
  $('scenario').href = './';
  $('scenario').textContent = '← Two-phone rehearsal';
}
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
for (const id of chain ? ['A', 'B', 'C'] : ['A', 'B']) {
  const panel = $('phone').content.firstElementChild.cloneNode(true);
  document.querySelector('.grid').insertBefore(panel, document.querySelector('.desk'));
  const find = (s) => panel.querySelector(s);
  find('h2').textContent = `Phone ${id} · ••• ${id === 'A' ? '006' : id === 'B' ? '007' : '008'}`;
  const input = find('form input');
  input.placeholder = 'Type a request or SMS reply';
  input.setAttribute('aria-label', 'Phone ' + id + ' message');
  const aloud = find('label input');
  aloud.disabled = !speech;
  const send = (text, mode = /^(yes|move|pass)\s+[a-f0-9]{8}$/i.test(text) ? 'sms' : 'voice') => {
    if (!text || busy || socket.readyState !== 1) return;
    speech?.cancel();
    recognition?.abort();
    lock(true);
    $('status').textContent = 'Processing request…';
    log(id, 'out', text);
    socket.send(JSON.stringify({ phone: id, mode, text }));
    input.value = '';
  };
  phones[id] = { log: find('.log'), aloud, input };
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
  if (chain) {
    const intro = {
      A: 'Booked for 9:30 tomorrow. Cancel by voice to release this opening.',
      B: 'Booked for 9:30 the following day. First on the waitlist for an earlier visit.',
      C: 'No appointment yet. Second on the waitlist. Both mornings work.',
    };
    log(id, 'in', intro[id]);
    if (id !== 'A') {
      find('.choices').hidden = true;
      find('.tools').hidden = true;
      input.placeholder = 'Reply to an SMS offer';
      find('form').onsubmit = (e) => {
        e.preventDefault();
        send(input.value.trim(), 'sms');
      };
    }
  } else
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
  for (const message of s.messages) {
    log(message.phone, 'sms', 'SMS · ' + message.body);
    const reply = message.body.match(/Reply (MOVE|YES) ([A-F0-9]{8})/);
    if (reply) {
      const { log: list, input } = phones[message.phone];
      for (const command of [reply[1], 'PASS']) {
        const option = document.createElement('button');
        option.textContent = 'Use ' + command;
        option.onclick = () => {
          input.value = command + ' ' + reply[2];
          input.focus();
        };
        list.lastElementChild.append(option);
      }
      list.scrollTop = list.scrollHeight;
    }
  }
  $('schedule').replaceChildren();
  const format = (date, options) => new Date(date).toLocaleString('en-US', { timeZone: s.zone, ...options });
  $('date').textContent = (chain ? 'General consultations · ' : 'Tomorrow · ') + s.zone;
  for (const [i, slot] of s.slots.entries()) {
    if (chain && i !== 0 && i !== 5 && slot.status === 'available') continue;
    const row = document.createElement('div');
    row.className = 'row ' + slot.status;
    const title = document.createElement('span');
    title.textContent =
      format(slot.at, {
        hour: 'numeric',
        minute: '2-digit',
        ...(chain || i >= 5 ? { month: 'short', day: 'numeric' } : {}),
      }) + (chain ? '' : ' · ' + slot.type.replaceAll('_', ' '));
    const state = document.createElement('b');
    state.textContent = slot.ending ? 'Booked · ' + names[slot.ending] : slot.status;
    if (slot.expires) state.dataset.until = slot.expires;
    row.append(title, state);
    $('schedule').append(row);
  }
  $('count').textContent = s.recovered;
  $('queue').textContent = s.queue.length;
  $('moved').textContent = s.moved;
  $('impact').textContent = s.moved
    ? `Visits brought forward by ${s.minutesEarlier % 60 === 0 ? s.minutesEarlier / 60 + ' hours' : s.minutesEarlier + ' minutes'} in total. Moves do not count as new bookings.`
    : 'Only a new waitlist booking counts as recovered.';
  const recipient = s.queue.find((w) => w.status === 'offered');
  const recipientName = recipient && names[recipient.ending];
  let guide;
  if (recipientName) {
    guide = [
      `Offer held for Phone ${recipientName}`,
      'Select the reply in the yellow text, review it, then Send. PASS skips only this time.',
    ];
  } else if (s.recovered) {
    guide = [
      s.moved ? 'B moved earlier. C received a new booking.' : 'Opening recovered',
      'Try repeating the reply. A second claim cannot create another booking.',
    ];
  } else if (chain) {
    guide = s.slots.some((slot) => slot.ending === '006')
      ? [
          'Cancel on Phone A',
          'B and C have already opted in. Cancel A’s appointment and confirm the exact time. B keeps the later booking until accepting a move.',
        ]
      : ['No active hold', 'Check the front desk for remaining openings. Start over to try another outcome.'];
  } else if (!s.slots.some((slot) => slot.ending === '006')) {
    guide = ['1 · Book on Phone A', 'Select Book tomorrow, review the exact time, then select Yes.'];
  } else if (!s.queue.length) {
    guide = ['2 · Join on Phone B', 'Select Join waitlist, review SMS consent, then select Yes on B.'];
  } else guide = ['3 · Cancel on Phone A', 'Select Cancel appointment, then Yes. Watch for the text on B.'];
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
