// jsdom smoke test for the published GitHub Pages site (no browser needed).
import { readFileSync } from 'node:fs';
let JSDOM;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {
  console.error('This verification script needs jsdom: run `npm i --no-save jsdom` first.');
  process.exit(1);
}

function load(htmlPath, scriptPaths, { url = 'https://example.test/ClinicLoop/' } = {}) {
  const html = readFileSync(htmlPath, 'utf8');
  const dom = new JSDOM(html, { url, runScripts: 'outside-only', pretendToBeVisual: true });
  const { window } = dom;
  window.HTMLElement.prototype.scrollIntoView = () => {};
  for (const p of scriptPaths) window.eval(readFileSync(p, 'utf8'));
  return dom;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- index.html + patient assistant ----
{
  const dom = load('index.html', ['pages/room.js', 'pages/connect.js', 'pages/patient.js']);
  const d = dom.window.document;
  await wait(50);
  const errors = [];
  if (!d.getElementById('log').textContent.includes('Hi!')) errors.push('greeting missing');
  if (!d.getElementById('agent').textContent.includes('Ready')) errors.push('agent label: ' + d.getElementById('agent').textContent);
  if (!d.querySelectorAll('#days button').length) errors.push('no day buttons');
  if (!d.querySelectorAll('#times button').length) errors.push('no time buttons');
  if (!d.querySelectorAll('#choices button').length) errors.push('no choices');
  // book via chat
  d.getElementById('message').value = 'Book a general consultation tomorrow at 9:30 AM.';
  d.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await wait(50);
  if (!d.getElementById('log').textContent.includes('confirm')) errors.push('no confirm ask: ' + d.getElementById('log').textContent);
  const yes = [...d.querySelectorAll('#choices button')].find((b) => b.textContent === 'Yes, confirm');
  if (!yes) errors.push('no Yes button'); else yes.click();
  await wait(50);
  if (d.getElementById('badge').textContent !== 'Booked') errors.push('badge: ' + d.getElementById('badge').textContent);
  // cancel flow
  d.getElementById('message').value = 'Cancel my appointment.';
  d.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await wait(50);
  const yes2 = [...d.querySelectorAll('#choices button')].find((b) => b.textContent === 'Yes, confirm');
  if (!yes2) errors.push('no Yes button for cancel'); else yes2.click();
  await wait(50);
  if (d.getElementById('badge').textContent === 'Booked') errors.push('still booked after cancel');
  // waitlist join
  d.getElementById('wait').click();
  await wait(50);
  const yes3 = [...d.querySelectorAll('#choices button')].find((b) => b.textContent === 'Yes, confirm');
  if (!yes3) errors.push('no Yes button for waitlist'); else yes3.click();
  await wait(50);
  if (d.getElementById('badge').textContent !== 'Waitlisted') errors.push('badge after waitlist: ' + d.getElementById('badge').textContent);
  // rebook: after cancelling, a one-tap "Book again" appears and preselects the same visit type
  const again = d.querySelector('#manage button');
  if (!again || !again.textContent.startsWith('Book again')) errors.push('rebook button missing after cancel');
  else if ((again.click(), d.getElementById('type').value) !== 'general_consultation')
    errors.push('rebook did not preselect the visit type');
  // Move visit: rebook first, then the guided flow gives visible feedback and completes the move
  {
    const clickChoice = (label) => {
      const b = [...d.querySelectorAll('#choices button')].find((x) => x.textContent === label);
      b && b.click();
    };
    // rebook via the picker (Book again preselected the type)
    d.querySelector('#times button').click(); await wait(30);
    clickChoice('Yes, confirm'); await wait(30);
    if (d.getElementById('badge').textContent !== 'Booked') errors.push('rebook did not complete');
    clickChoice('Move visit'); await wait(30);
    if (!d.getElementById('log').textContent.includes('Pick a new time under'))
      errors.push('Move visit gives no guidance');
    if (!d.querySelector('.picker.attention')) errors.push('Move visit does not highlight the picker');
    const t = [...d.querySelectorAll('#times button')][0];
    if (!t) errors.push('no time buttons for move');
    else {
      t.click(); await wait(30);
      clickChoice('Yes, confirm'); await wait(30);
      if (d.getElementById('badge').textContent !== 'Booked') errors.push('move did not complete');
    }
  }
  // booking shows a confirmation text; waitlist shows queue position; desk card present
  if (![...d.querySelectorAll('#log .sms')].some((e) => e.textContent.includes('Appointment confirmed:')))
    errors.push('confirmation text missing after booking');
  if (!d.querySelector('.desk-card')) errors.push('Prefer a person card missing');
  if (!d.querySelector('.policy-note')) errors.push('policy note missing');
  // Twilio showcase is present; live-call CTA stays hidden without the clinic server
  if (!d.getElementById('twilio')) errors.push('Twilio section missing');
  if (!d.getElementById('callCta')?.hidden) errors.push('call CTA should be hidden without the server');
  console.log('index.html:', errors.length ? 'FAIL\n  - ' + errors.join('\n  - ') : 'OK (book, cancel, rebook, waitlist flows + Twilio section)');
  if (errors.length) process.exitCode = 1;
}

// ---- element ID contract for patient.js ----
{
  const html = readFileSync('index.html', 'utf8');
  const js = readFileSync('pages/patient.js', 'utf8');
  const ids = [...js.matchAll(/\$\('([\w-]+)'\)/g)].map((m) => m[1]);
  const missing = [...new Set(ids)].filter((id) => !html.includes(`id="${id}"`) && !['launch2', 'launch3'].includes(id));
  console.log('id contract:', missing.length ? 'MISSING ' + missing.join(', ') : 'OK');
  if (missing.length) process.exitCode = 1;
}

// ---- patient page: incoming SMS offer journey ----
{
  const html = readFileSync('index.html', 'utf8');
  const dom = new JSDOM(html, { url: 'https://example.test/ClinicLoop/', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  w.HTMLElement.prototype.scrollIntoView = () => {};
  w.eval(readFileSync('pages/room.js', 'utf8'));
  // Wrap the room factory to inject a realistic offered state (what a live server sends
  // when another caller cancels and this waitlisted caller receives the SMS offer).
  const realCreate = w.createBrowserRoom;
  let injected = null;
  w.createBrowserRoom = (chain, patientMode) => {
    const room = realCreate(chain, patientMode);
    const merged = (v) => (injected ? { ...v, ...injected } : v);
    return {
      view: () => merged(room.view()),
      expire: room.expire,
      turn: (payload) => {
        if (payload.text === '__inject__') {
          const v = room.view();
          injected = {
            slots: v.slots.map((s, i) => (i === 0 ? { ...s, status: 'held', ending: null, expires: new Date(Date.now() + 600000).toISOString() } : s)),
            queue: [{ ending: '006', type: 'general_consultation', status: 'offered' }],
            messages: [{ phone: 'A', body: 'Opening: general consultation · Fri, Dec 25, 9:30 AM IST. Reply YES ABCD1234 within 15 minutes or PASS ABCD1234 to skip.' }],
          };
          return { ...merged(v), phone: 'A', mode: 'voice', answer: '', pending: false };
        }
        return merged(room.turn(payload));
      },
    };
  };
  w.eval(readFileSync('pages/connect.js', 'utf8'));
  w.eval(readFileSync('pages/patient.js', 'utf8'));
  await wait(50);
  const d = w.document;
  const errors = [];
  d.getElementById('message').value = '__inject__';
  d.querySelector('form').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  await wait(50);
  const sms = d.querySelector('#log .sms');
  if (!sms) errors.push('SMS bubble missing');
  else {
    if (!sms.textContent.includes('YES ABCD1234')) errors.push('SMS body wrong');
    if (sms.querySelectorAll('button').length !== 2) errors.push('expected 2 reply buttons');
  }
  if (d.getElementById('badge').textContent !== 'Offer held') errors.push('badge: ' + d.getElementById('badge').textContent);
  if (!d.querySelector('.offer-banner')) errors.push('offer banner missing');
  else if (!/left/.test(d.querySelector('.offer-banner').textContent)) errors.push('countdown missing');
  injected = null;
  const passBtn = [...d.querySelectorAll('#log .sms button')].find((b) => b.textContent.includes('PASS'));
  if (!passBtn) errors.push('PASS button missing');
  else {
    passBtn.click();
    await wait(50);
    if (!d.getElementById('log').textContent.includes('PASS ABCD1234')) errors.push('PASS reply not sent');
  }
  console.log('index.html SMS offer:', errors.length ? 'FAIL\n  - ' + errors.join('\n  - ') : 'OK (SMS bubble, reply buttons, held-offer badge, countdown, PASS wiring)');
  if (errors.length) process.exitCode = 1;
}

// ---- judges.html: judge guide page contract ----
{
  const dom = new JSDOM(readFileSync('judges.html', 'utf8'), {
    url: 'https://example.test/ClinicLoop/judges.html',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  w.eval(readFileSync('pages/judges.js', 'utf8'));
  const d = w.document;
  const errors = [];
  if (d.querySelectorAll('.access-card').length !== 3) errors.push('expected 3 access cards');
  if (d.querySelectorAll('.drive-list li').length !== 4) errors.push('expected 4 test-drive steps');
  if (d.querySelectorAll('.criteria-card').length !== 6) errors.push('expected 6 criteria cards');
  if (!d.getElementById('callCta').hidden) errors.push('call CTA should be hidden without the server');
  if (d.getElementById('callNote').hidden) errors.push('call note should show without the server');
  if (!d.body.textContent.includes('testing access')) errors.push('testing access direction missing');
  console.log('judges.html:', errors.length ? 'FAIL\n  - ' + errors.join('\n  - ') : 'OK (access cards, test drive, criteria, server-only CTA)');
  if (errors.length) process.exitCode = 1;
}
process.exit(process.exitCode || 0);
