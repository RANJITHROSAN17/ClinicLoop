const start = document.getElementById('start'),
  stop = document.getElementById('stop'),
  statusLine = document.getElementById('status');
let current;
function end(session, message) {
  if (current !== session) return;
  current = null;
  session.device?.destroy();
  statusLine.textContent = message;
  start.disabled = false;
  stop.disabled = true;
  document.getElementById('languages').hidden = true;
}
start.onclick = async () => {
  const session = (current = {});
  start.disabled = true;
  stop.disabled = false;
  statusLine.textContent = 'Connecting… Allow microphone access when prompted.';
  const fail = () => end(session, 'Cannot connect. Check microphone permission and try again.');
  try {
    const result = await fetch('token', { method: 'POST', headers: { 'X-ClinicLoop-Call': 'start' } });
    if (result.status === 429) return end(session, 'Demo call limit reached. Please try again later.');
    if (!result.ok) throw new Error();
    const { token, bilingual } = await result.json();
    if (current !== session) return;
    const device = (session.device = new Twilio.Device(token));
    device.on('error', fail);
    const call = (session.call = await device.connect());
    if (current !== session) {
      call.disconnect();
      return;
    }
    call.on('accept', () => {
      statusLine.textContent = 'Connected · AI assistant';
      document.getElementById('languages').hidden = !bilingual;
    });
    call.on('error', fail);
    for (const name of ['disconnect', 'cancel', 'reject']) call.on(name, () => end(session, 'Call ended.'));
  } catch {
    fail();
  }
};
for (const key of document.querySelectorAll('[data-digit]'))
  key.onclick = () => current?.call?.sendDigits(key.dataset.digit);
stop.onclick = () => {
  if (current) end(current, 'Call ended.');
};
window.addEventListener('pagehide', () => stop.click());
