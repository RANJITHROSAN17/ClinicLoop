import { CLINIC_TIMEZONE } from '../config.js';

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

export function dateAtOffset(offsetDays: number, now: Date): string {
  const today = clinicDateParts(now);
  const shifted = new Date(Date.UTC(today.year, today.month - 1, today.day + offsetDays));
  return [
    shifted.getUTCFullYear().toString().padStart(4, '0'),
    (shifted.getUTCMonth() + 1).toString().padStart(2, '0'),
    shifted.getUTCDate().toString().padStart(2, '0'),
  ].join('-');
}

/** Convert clinic-local wall time to UTC using the configured IANA timezone. */
export function clinicLocalTimeToUtc(localDate: string, localTime: string): string {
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
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59
  )
    throw new Error(`Invalid seed date/time: ${localDate} ${localTime}`);

  let candidateUtc = localAsUtc;
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: CLINIC_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const localParts = new Map(
      formatter.formatToParts(new Date(candidateUtc)).map((part) => [part.type, part.value]),
    );
    const representedAsUtc = Date.UTC(
      Number(localParts.get('year')),
      Number(localParts.get('month')) - 1,
      Number(localParts.get('day')),
      Number(localParts.get('hour')),
      Number(localParts.get('minute')),
      Number(localParts.get('second')),
    );
    const offsetMs = representedAsUtc - candidateUtc;
    const correctedUtc = localAsUtc - offsetMs;
    if (correctedUtc === candidateUtc) break;
    candidateUtc = correctedUtc;
  }

  const result = new Date(candidateUtc);
  const resultParts = new Map(formatter.formatToParts(result).map((part) => [part.type, part.value]));
  if (
    Number(resultParts.get('year')) !== year ||
    Number(resultParts.get('month')) !== month ||
    Number(resultParts.get('day')) !== day ||
    Number(resultParts.get('hour')) !== hour ||
    Number(resultParts.get('minute')) !== minute
  )
    throw new Error(`Clinic-local time does not exist in ${CLINIC_TIMEZONE}: ${localDate} ${localTime}`);
  return result.toISOString();
}

/** Calendar-day math for the offline rehearsal (not 24-hour offsets across DST). */
export function requestedWindow(text: string, now: Date) {
  const today = new Date(dateAtOffset(0, now) + 'T00:00:00Z').getUTCDay();
  const weekday = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].findIndex(
    (day) => text.includes(day),
  );
  let offset = 0;
  let span = 14;
  if (text.includes('next week')) {
    offset = (8 - today) % 7 || 7;
    span = 7;
    if (weekday !== -1) {
      offset += (weekday + 6) % 7;
      span = 1;
    }
  } else if (weekday !== -1) {
    offset = (weekday - today + 7) % 7 || 7;
    span = 1;
  } else if (text.includes('tomorrow')) {
    offset = text.includes('day after tomorrow') ? 2 : 1;
    span = 1;
  } else if (text.includes('today')) span = 1;
  const at = (day: number, time: string) => clinicLocalTimeToUtc(dateAtOffset(day, now), time);
  const deadline = /\b(?:leave|finish|be done|be out) by (1[0-2]|0?[1-9])(?::([0-5]\d))?\s*([ap])\.?m\b/.exec(text);
  if (deadline && span === 1) {
    const hour = Number(deadline[1]) % 12 + (deadline[3] === 'p' ? 12 : 0);
    return {
      windowStart: at(offset, text.includes('afternoon') ? '12:00' : '00:00'),
      windowEnd: at(offset, `${String(hour).padStart(2, '0')}:${deadline[2] ?? '00'}`),
    };
  }
  return {
    windowStart: at(offset, text.includes('afternoon') ? '12:00' : '00:00'),
    windowEnd: span === 1 && text.includes('morning') ? at(offset, '12:00') : at(offset + span, '00:00'),
  };
}
