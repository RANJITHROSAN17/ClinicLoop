import { CLINIC_NAME, CLINIC_TIMEZONE, DATABASE_PATH } from '../config.js';
import { openDatabase } from '../db/connection.js';

interface SlotView {
  id: string;
  appointment_type: string;
  starts_at_utc: string;
  ends_at_utc: string;
  status: string;
  patient_phone_e164: string | null;
}

interface WaitlistView {
  id: string;
  appointment_type: string;
  patient_phone_e164: string;
  window_start_utc: string;
  window_end_utc: string;
  status: string;
  created_at_utc: string;
}

// Constructed once per process so the watch-mode refresh does not rebuild formatters.
const scheduleTimeFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: CLINIC_TIMEZONE,
  weekday: 'short',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h12',
  timeZoneName: 'short',
});
const timeZoneNameFormatter = new Intl.DateTimeFormat('en', { timeZone: CLINIC_TIMEZONE, timeZoneName: 'short' });
const cachedTimeZoneLabel = CLINIC_TIMEZONE === 'Asia/Kolkata'
  ? 'IST'
  : (timeZoneNameFormatter.formatToParts(new Date()).find((part) => part.type === 'timeZoneName')?.value ?? CLINIC_TIMEZONE);

function timeZoneLabel(): string {
  return cachedTimeZoneLabel;
}

function formatClinicTime(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return 'INVALID TIMESTAMP';
  const parts = scheduleTimeFormatter.formatToParts(date);
  const dateTime = parts.filter((part) => part.type !== 'timeZoneName').map((part) => part.value).join('').trim();
  return `${dateTime} ${timeZoneLabel()}`;
}

function label(value: string): string {
  return value.replaceAll('_', ' ');
}

function safePhone(phone: string): string {
  if (phone.length < 7) return 'hidden';
  return `${phone.slice(0, 4)}••••${phone.slice(-3)}`;
}

function pad(value: string, width: number): string {
  return value.length > width ? `${value.slice(0, width - 1)}…` : value.padEnd(width);
}

function renderSchedule(): string {
  const database = openDatabase();
  try {
    const now = new Date().toISOString();
    const upperBound = new Date(Date.now() + 11 * 86_400_000).toISOString();
    const slots = database.prepare(`
      SELECT s.id, s.appointment_type, s.starts_at_utc, s.ends_at_utc, s.status,
             a.patient_phone_e164
      FROM slots AS s
      LEFT JOIN appointments AS a ON a.slot_id = s.id AND a.status = 'booked'
      WHERE s.starts_at_utc >= ? AND s.starts_at_utc < ?
      ORDER BY s.starts_at_utc ASC
      LIMIT 60
    `).all(now, upperBound) as SlotView[];

    const waitlist = database.prepare(`
      SELECT id, appointment_type, patient_phone_e164, window_start_utc,
             window_end_utc, status, created_at_utc
      FROM waitlist
      WHERE status IN ('waiting', 'offered')
      ORDER BY created_at_utc ASC
      LIMIT 20
    `).all() as WaitlistView[];

    const activeOffers = (database.prepare(`
      SELECT COUNT(*) AS count FROM waitlist_offers WHERE status IN ('queued', 'sent')
    `).get() as { count: number }).count;
    const queuedMessages = (database.prepare(`
      SELECT COUNT(*) AS count FROM sms_outbox WHERE status = 'queued'
    `).get() as { count: number }).count;

    const lines: string[] = [
      `${CLINIC_NAME} — LIVE SCHEDULE`,
      `Clinic timezone: ${CLINIC_TIMEZONE} (displayed as ${timeZoneLabel()})    Refreshed: ${formatClinicTime(now)}`,
      `Database: ${DATABASE_PATH}`,
      '',
      'UPCOMING SLOTS (next 11 days)',
      `${pad('LOCAL DATE / TIME', 31)} ${pad('TYPE', 26)} ${pad('STATUS', 10)} PHONE`,
      `${'─'.repeat(31)} ${'─'.repeat(26)} ${'─'.repeat(10)} ${'─'.repeat(12)}`,
    ];

    if (slots.length === 0) lines.push('  No upcoming slots. Run `npm run seed` to load fictional demo data.');
    for (const slot of slots) {
      const phone = slot.patient_phone_e164 ? safePhone(slot.patient_phone_e164) : '—';
      lines.push(`${pad(formatClinicTime(slot.starts_at_utc), 31)} ${pad(label(slot.appointment_type), 26)} ${pad(slot.status, 10)} ${phone}`);
    }

    lines.push('', 'WAITLIST (oldest first)', `${pad('TYPE', 26)} ${pad('CALLER', 16)} ${pad('STATUS', 10)} WINDOW`);
    lines.push(`${'─'.repeat(26)} ${'─'.repeat(16)} ${'─'.repeat(10)} ${'─'.repeat(42)}`);
    if (waitlist.length === 0) lines.push('  No active waitlist entries.');
    for (const entry of waitlist) {
      lines.push(`${pad(label(entry.appointment_type), 26)} ${pad(safePhone(entry.patient_phone_e164), 16)} ${pad(entry.status, 10)} ${formatClinicTime(entry.window_start_utc)} – ${formatClinicTime(entry.window_end_utc)}`);
    }

    lines.push('', `Active waitlist offers: ${activeOffers}    Queued SMS: ${queuedMessages}`);
    return lines.join('\n');
  } finally {
    database.close();
  }
}

function parseArguments(args: string[]): { watch: boolean; intervalMs: number } {
  let watch = false;
  let intervalMs = 2000;
  for (const arg of args) {
    if (arg === '--watch') {
      watch = true;
      continue;
    }
    if (arg.startsWith('--interval=')) {
      const parsed = Number(arg.slice('--interval='.length));
      if (!Number.isInteger(parsed) || parsed < 500 || parsed > 60_000) {
        throw new Error('--interval must be an integer between 500 and 60000 milliseconds.');
      }
      intervalMs = parsed;
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  return { watch, intervalMs };
}

async function run(): Promise<void> {
  let options: { watch: boolean; intervalMs: number };
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Invalid command-line options.');
    console.error('Usage: npm run schedule [-- --watch] [-- --interval=2000]');
    process.exitCode = 2;
    return;
  }

  if (!options.watch) {
    try {
      console.log(renderSchedule());
    } catch (error) {
      console.error('Could not read the ClinicLoop schedule:', error instanceof Error ? error.message : 'Unknown error');
      process.exitCode = 1;
    }
    return;
  }

  let stopped = false;
  const stop = (): void => {
    stopped = true;
    process.stdout.write('\nSchedule viewer stopped.\n');
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  while (!stopped) {
    try {
      if (process.stdout.isTTY) process.stdout.write('\u001b[2J\u001b[H');
      else process.stdout.write('\n\n');
      process.stdout.write(`${renderSchedule()}\n`);
      process.stdout.write(`Refreshing every ${options.intervalMs} ms. Press Ctrl+C to stop.\n`);
    } catch (error) {
      console.error('Schedule refresh failed:', error instanceof Error ? error.message : 'Unknown error');
    }
    if (!stopped) await new Promise<void>((resolve) => setTimeout(resolve, options.intervalMs));
  }
}

void run();
