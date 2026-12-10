import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { CLINIC_TIMEZONE, DATABASE_PATH } from '../config.js';
import { openDatabase } from './connection.js';

type AppointmentType = 'general_consultation' | 'follow_up' | 'vaccination';

interface SeedSlot {
  id: string;
  appointmentType: AppointmentType;
  localDate: string;
  localTime: string;
  status: 'available' | 'booked';
}

const DAILY_SLOTS: ReadonlyArray<{ appointmentType: AppointmentType; time: string }> = [
  { appointmentType: 'general_consultation', time: '09:30' },
  { appointmentType: 'general_consultation', time: '10:30' },
  { appointmentType: 'follow_up', time: '11:30' },
  { appointmentType: 'follow_up', time: '14:00' },
  { appointmentType: 'vaccination', time: '15:00' },
];

const FICTIONAL_TEST_PHONES = ['+15005550006', '+15005550007', '+15005550008'] as const;

function clinicDateParts(date: Date): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: CLINIC_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const values = new Map(parts.map((part) => [part.type, part.value]));
  const year = Number(values.get('year'));
  const month = Number(values.get('month'));
  const day = Number(values.get('day'));
  if (!year || !month || !day) throw new Error('Could not determine today in the clinic timezone.');
  return { year, month, day };
}

function dateAtOffset(offsetDays: number, now: Date): string {
  const today = clinicDateParts(now);
  const shifted = new Date(Date.UTC(today.year, today.month - 1, today.day + offsetDays));
  return [
    shifted.getUTCFullYear().toString().padStart(4, '0'),
    (shifted.getUTCMonth() + 1).toString().padStart(2, '0'),
    shifted.getUTCDate().toString().padStart(2, '0'),
  ].join('-');
}

/** Convert clinic-local wall time to UTC using the configured IANA timezone. */
function clinicLocalTimeToUtc(localDate: string, localTime: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(localDate);
  const timeMatch = /^(\d{2}):(\d{2})$/.exec(localTime);
  if (!match || !timeMatch) throw new Error(`Invalid seed date/time: ${localDate} ${localTime}`);
  const [, yearText, monthText, dayText] = match;
  const [, hourText, minuteText] = timeMatch;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const localAsUtc = Date.UTC(year, month - 1, day, hour, minute);
  const check = new Date(localAsUtc);
  if (
    check.getUTCFullYear() !== year || check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day || hour > 23 || minute > 59
  ) throw new Error(`Invalid seed date/time: ${localDate} ${localTime}`);

  let candidateUtc = localAsUtc;
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: CLINIC_TIMEZONE,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const localParts = new Map(formatter.formatToParts(new Date(candidateUtc)).map((part) => [part.type, part.value]));
    const representedAsUtc = Date.UTC(
      Number(localParts.get('year')), Number(localParts.get('month')) - 1,
      Number(localParts.get('day')), Number(localParts.get('hour')),
      Number(localParts.get('minute')), Number(localParts.get('second')),
    );
    const offsetMs = representedAsUtc - candidateUtc;
    const correctedUtc = localAsUtc - offsetMs;
    if (correctedUtc === candidateUtc) break;
    candidateUtc = correctedUtc;
  }

  const result = new Date(candidateUtc);
  const resultParts = new Map(formatter.formatToParts(result).map((part) => [part.type, part.value]));
  if (
    Number(resultParts.get('year')) !== year || Number(resultParts.get('month')) !== month ||
    Number(resultParts.get('day')) !== day || Number(resultParts.get('hour')) !== hour ||
    Number(resultParts.get('minute')) !== minute
  ) throw new Error(`Clinic-local time does not exist in ${CLINIC_TIMEZONE}: ${localDate} ${localTime}`);
  return result.toISOString();
}

function makeSlotId(slot: Pick<SeedSlot, 'appointmentType' | 'localDate' | 'localTime'>): string {
  return `seed-${slot.appointmentType}-${slot.localDate}-${slot.localTime.replace(':', '')}`;
}

export function seedDatabase(databasePath = DATABASE_PATH, now = new Date()): {
  slotsCreatedOrPresent: number;
  appointmentsCreatedOrPresent: number;
  waitlistCreatedOrPresent: number;
} {
  const database = openDatabase({ databasePath });
  try {
    const slots: SeedSlot[] = [];
    for (let dayOffset = 1; dayOffset <= 10; dayOffset += 1) {
      const localDate = dateAtOffset(dayOffset, now);
      for (const definition of DAILY_SLOTS) {
        const localTime = definition.time;
        const status: SeedSlot['status'] =
          (dayOffset === 1 && localTime === '09:30') ||
          (dayOffset === 2 && localTime === '11:30') ||
          (dayOffset === 3 && localTime === '15:00')
            ? 'booked'
            : 'available';
        const slot: SeedSlot = {
          id: makeSlotId({ appointmentType: definition.appointmentType, localDate, localTime }),
          appointmentType: definition.appointmentType,
          localDate,
          localTime,
          status,
        };
        slots.push(slot);
      }
    }

    const nowIso = now.toISOString();
    const slotInsert = database.prepare(`
      INSERT INTO slots (id, appointment_type, starts_at_utc, ends_at_utc, status, created_at_utc)
      VALUES (@id, @appointmentType, @startsAtUtc, @endsAtUtc, @status, @createdAtUtc)
      ON CONFLICT(id) DO NOTHING
    `);
    const appointmentInsert = database.prepare(`
      INSERT INTO appointments (
        id, slot_id, patient_phone_e164, appointment_type, status, created_at_utc, updated_at_utc
      ) VALUES (@id, @slotId, @phone, @appointmentType, 'booked', @createdAtUtc, @updatedAtUtc)
      ON CONFLICT(id) DO NOTHING
    `);
    const waitlistInsert = database.prepare(`
      INSERT INTO waitlist (
        id, patient_phone_e164, appointment_type, window_start_utc, window_end_utc,
        sms_consent, status, created_at_utc
      ) VALUES (@id, @phone, @appointmentType, @windowStartUtc, @windowEndUtc, 1, 'waiting', @createdAtUtc)
      ON CONFLICT(id) DO NOTHING
    `);

    const runSeed = database.transaction(() => {
      for (const slot of slots) {
        const startsAtUtc = clinicLocalTimeToUtc(slot.localDate, slot.localTime);
        const endsAtUtc = new Date(Date.parse(startsAtUtc) + 30 * 60_000).toISOString();
        slotInsert.run({
          id: slot.id,
          appointmentType: slot.appointmentType,
          startsAtUtc,
          endsAtUtc,
          status: slot.status,
          createdAtUtc: nowIso,
        });
      }

      const bookedSlots = slots.filter((slot) => slot.status === 'booked');
      bookedSlots.forEach((slot, index) => {
        appointmentInsert.run({
          id: `seed-appointment-${slot.id}`,
          slotId: slot.id,
          phone: FICTIONAL_TEST_PHONES[index % FICTIONAL_TEST_PHONES.length],
          appointmentType: slot.appointmentType,
          createdAtUtc: new Date(now.getTime() - (index + 1) * 86_400_000).toISOString(),
          updatedAtUtc: nowIso,
        });
      });

      const waitlistDefinitions: ReadonlyArray<{
        suffix: string;
        phone: (typeof FICTIONAL_TEST_PHONES)[number];
        appointmentType: AppointmentType;
        startOffset: number;
        endOffset: number;
        createdDaysAgo: number;
      }> = [
        { suffix: 'general-first', phone: FICTIONAL_TEST_PHONES[0], appointmentType: 'general_consultation', startOffset: 1, endOffset: 6, createdDaysAgo: 3 },
        { suffix: 'general-second', phone: FICTIONAL_TEST_PHONES[1], appointmentType: 'general_consultation', startOffset: 1, endOffset: 8, createdDaysAgo: 2 },
        { suffix: 'followup-first', phone: FICTIONAL_TEST_PHONES[2], appointmentType: 'follow_up', startOffset: 1, endOffset: 7, createdDaysAgo: 1 },
        { suffix: 'vaccination-first', phone: FICTIONAL_TEST_PHONES[0], appointmentType: 'vaccination', startOffset: 2, endOffset: 9, createdDaysAgo: 1 },
      ];

      for (const entry of waitlistDefinitions) {
        const windowStartUtc = clinicLocalTimeToUtc(dateAtOffset(entry.startOffset, now), '00:00');
        const windowEndUtc = clinicLocalTimeToUtc(dateAtOffset(entry.endOffset, now), '23:59');
        waitlistInsert.run({
          id: `seed-waitlist-${dateAtOffset(0, now)}-${entry.suffix}`,
          phone: entry.phone,
          appointmentType: entry.appointmentType,
          windowStartUtc,
          windowEndUtc,
          createdAtUtc: new Date(now.getTime() - entry.createdDaysAgo * 86_400_000).toISOString(),
        });
      }
    });
    runSeed();

    return {
      slotsCreatedOrPresent: (database.prepare('SELECT COUNT(*) AS count FROM slots').get() as { count: number }).count,
      appointmentsCreatedOrPresent: (database.prepare('SELECT COUNT(*) AS count FROM appointments').get() as { count: number }).count,
      waitlistCreatedOrPresent: (database.prepare('SELECT COUNT(*) AS count FROM waitlist').get() as { count: number }).count,
    };
  } finally {
    database.close();
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
if (invokedPath && import.meta.url === pathToFileURL(invokedPath).href) {
  try {
    const counts = seedDatabase();
    console.log(`Seed complete for Tambaram Care Clinic (${CLINIC_TIMEZONE}).`);
    console.log(`Slots: ${counts.slotsCreatedOrPresent}`);
    console.log(`Appointments: ${counts.appointmentsCreatedOrPresent}`);
    console.log(`Waitlist entries: ${counts.waitlistCreatedOrPresent}`);
    console.log(`Database: ${DATABASE_PATH}`);
    console.log('Seed contact numbers are fictional Twilio test numbers; no message was sent.');
  } catch (error) {
    console.error('ClinicLoop seed failed:', error instanceof Error ? error.message : 'Unknown error');
    process.exitCode = 1;
  }
}
