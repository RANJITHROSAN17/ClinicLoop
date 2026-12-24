// jsdom smoke test for the staff launcher + operations dashboard and the judge walkthrough.
import { readFileSync } from 'node:fs';
let JSDOM;
try {
  ({ JSDOM } = await import('jsdom'));
} catch {
  console.error('This verification script needs jsdom: run `npm i --no-save jsdom` first.');
  process.exit(1);
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- staff.html + dashboard ----
{
  const dom = new JSDOM(readFileSync('staff.html', 'utf8'), {
    url: 'https://example.test/ClinicLoop/staff.html',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  w.fetch = async (u) => ({ ok: true, text: async () => readFileSync(u.split('?')[0], 'utf8') });
  w.eval(readFileSync('pages/simulation.js', 'utf8'));
  w.eval(readFileSync('pages/start.js', 'utf8'));
  await wait(100);
  const d = w.document;
  const errors = [];
  // start.js injects the markup once the stylesheet loads; jsdom never fires that
  // onload, so perform the same injection here.
  const tpl = new w.DOMParser().parseFromString(readFileSync('dashboard/index.html', 'utf8'), 'text/html');
  d.body.replaceChildren(...tpl.body.children);
  w.pagesDemo = w.createPagesDemo();
  try {
    w.eval(readFileSync('dashboard/app.js', 'utf8'));
  } catch (e) {
    errors.push('app.js threw: ' + e.message);
  }
  await wait(150);
  if (!d.getElementById('metrics').children.length) errors.push('no metrics rendered');
  if (!d.getElementById('rows').children.length) errors.push('no schedule rows');
  if (d.getElementById('demo').hidden) errors.push('simulate button hidden in demo mode');
  // front-desk action loop: cancel from the desk, then claim the simulated SMS reply
  let cancelBtn = null, dayTried = 0;
  while (!cancelBtn && dayTried < 10) {
    cancelBtn = d.querySelector('#rows [data-desk-cancel]');
    if (!cancelBtn) {
      const next = d.querySelector('#dates .arrow[data-step="7"]');
      if (!next || next.disabled) break;
      next.click();
      dayTried++;
      await wait(10);
    }
  }
  if (!cancelBtn) errors.push('no desk cancel action');
  else {
    cancelBtn.click();
    await wait(50);
    if (!d.querySelector('#attention .desk-note')) errors.push('no desk notice after cancel');
    const cont = d.getElementById('continue');
    if (!cont || !cont.textContent.includes('SMS')) errors.push('no claim step after desk cancel');
    else {
      cont.click();
      await wait(50);
      if (d.querySelector('#attention .desk-hold')) errors.push('hold not cleared after claim');
      const recovered = [...d.querySelectorAll('.metric b')].map((b) => b.textContent)[3];
      if (recovered !== '1') errors.push('recovered metric after desk loop: ' + recovered);
    }
  }
  // waitlist: search + offer a specific opening to a specific caller
  {
    w.location.hash = 'waitlist';
    w.dispatchEvent(new w.Event('hashchange'));
    await wait(30);
    const rows = () => d.querySelectorAll('#queue .row:not(.heading)').length;
    if (rows() < 1) errors.push('no waitlist rows');
    const search = d.getElementById('waitlistSearch');
    search.value = 'zzz';
    search.dispatchEvent(new w.Event('input'));
    await wait(20);
    if (!d.getElementById('queue').textContent.includes('No waitlist entries match'))
      errors.push('search no-match state missing');
    search.value = 'vaccination';
    search.dispatchEvent(new w.Event('input'));
    await wait(20);
    if (rows() !== 1) errors.push('type search rows: ' + rows());
    search.value = '';
    search.dispatchEvent(new w.Event('input'));
    await wait(20);
    const btn = d.querySelector('#queue [data-offer-send]');
    if (!btn) errors.push('no targeted offer button');
    else {
      btn.click();
      await wait(50);
      const notice = d.querySelector('#attention .desk-note');
      if (!notice || !notice.textContent.includes('held for'))
        errors.push('targeted offer notice: ' + (notice && notice.textContent));
    }
  }
  console.log('staff.html + dashboard:', errors.length ? 'FAIL\n  - ' + errors.join('\n  - ') : 'OK (renders, desk loop, waitlist search + targeted offer)');
  if (errors.length) process.exitCode = 1;
}

// ---- judge page: full two-caller recovery loop ----
{
  const dom = new JSDOM(readFileSync('judge/index.html', 'utf8'), {
    url: 'https://example.test/ClinicLoop/judge/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const w = dom.window;
  const errors = [];
  w.eval(readFileSync('pages/room.js', 'utf8'));
  w.eval(readFileSync('pages/connect.js', 'utf8'));
  w.eval(readFileSync('judge/app.js', 'utf8'));
  await wait(100);
  const d = w.document;
  const phones = d.querySelectorAll('.phone');
  if (phones.length !== 2) errors.push('phones: ' + phones.length);
  if (!d.getElementById('schedule').children.length) errors.push('no schedule');
  if (!d.getElementById('status').textContent.includes('Simulated'))
    errors.push('status: ' + d.getElementById('status').textContent);
  const send = (i, text) => {
    const f = phones[i].querySelector('form input');
    f.value = text;
    phones[i].querySelector('form').dispatchEvent(new w.Event('submit', { bubbles: true, cancelable: true }));
  };
  const waitIdle = async () => {
    for (let i = 0; i < 100; i++) {
      await wait(20);
      if (!phones[0].querySelector('button').disabled) break;
    }
  };
  send(0, 'Book a general consultation tomorrow at 10:30 AM.'); await waitIdle();
  send(0, 'Yes'); await waitIdle();
  send(1, 'Waitlist for a general consultation for the next two days. I consent to SMS offers.'); await waitIdle();
  send(1, 'Yes'); await waitIdle();
  send(0, 'Cancel my appointment.'); await waitIdle();
  send(0, 'Yes'); await waitIdle();
  const sms = [...phones[1].querySelectorAll('.sms')].map((e) => e.textContent).join('|');
  const m = sms.match(/Reply (YES) ([A-F0-9]{8})/);
  if (!m) errors.push('no offer SMS on B: ' + sms);
  else { send(1, m[1] + ' ' + m[2]); await waitIdle(); }
  if (d.getElementById('count').textContent !== '1') errors.push('recovered: ' + d.getElementById('count').textContent);
  console.log('judge:', errors.length ? 'FAIL\n  - ' + errors.join('\n  - ') : 'OK (full two-caller recovery loop works)');
  if (errors.length) process.exitCode = 1;
}
process.exit(process.exitCode || 0);
