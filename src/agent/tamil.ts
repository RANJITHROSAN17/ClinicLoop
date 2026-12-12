import { CLINIC_TIMEZONE } from '../config.js';
import type { AppointmentType } from '../domain/validation.js';

const formatter = new Intl.DateTimeFormat('ta-IN', {
  timeZone: CLINIC_TIMEZONE,
  dateStyle: 'full',
  timeStyle: 'short',
});
const types: Record<AppointmentType, string> = {
  general_consultation: 'பொது மருத்துவ ஆலோசனை',
  follow_up: 'மறு ஆலோசனை',
  vaccination: 'தடுப்பூசி',
};
export function tamilTime(utc: string): string {
  return formatter.format(new Date(utc));
}
export function tamilReadback(
  action: 'book' | 'cancel' | 'reschedule' | 'join_waitlist',
  type: AppointmentType,
  start: string,
  end?: string,
) {
  const when = tamilTime(start);
  const zone = CLINIC_TIMEZONE === 'Asia/Kolkata' ? 'இந்திய நேரப்படி' : CLINIC_TIMEZONE;
  const other = end ? tamilTime(end) : '';
  const question = {
    book: `${when} நேரத்திற்கு முன்பதிவு செய்யவா?`,
    cancel: `${when} நேரத்திற்கான முன்பதிவை ரத்து செய்யவா?`,
    reschedule: `${when} நேரத்திலிருந்து ${other} நேரத்திற்கு முன்பதிவை மாற்றவா?`,
    join_waitlist: `${when} முதல் ${other} வரையிலான காத்திருப்புப் பட்டியலில் சேரவா? இடம் கிடைத்தால் குறுஞ்செய்தி பெறவும் சம்மதிக்கிறீர்களா?`,
  }[action];
  return `${types[type]}. ${zone}, ${question} உறுதி செய்ய ஆம் அல்லது வேண்டாம் என்று சொல்லுங்கள்.`;
}
export const tamilFallback =
  'மருத்துவ ஆலோசனை வழங்க முடியாது. மருத்துவரை அல்லது மருத்துவமனை ஊழியர்களைத் தொடர்பு கொள்ளுங்கள்.';
