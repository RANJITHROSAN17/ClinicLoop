import 'dotenv/config';
import path from 'node:path';

export const CLINIC_TIMEZONE = process.env.CLINIC_TIMEZONE?.trim() || 'Asia/Kolkata';
export const CLINIC_NAME = process.env.CLINIC_NAME?.trim() || 'Tambaram Care Clinic';

function resolveDatabasePath(value: string | undefined): string {
  const configuredPath = value?.trim() || 'data/clinicloop.sqlite';
  return path.isAbsolute(configuredPath)
    ? configuredPath
    : path.resolve(process.cwd(), configuredPath);
}

export const DATABASE_PATH = resolveDatabasePath(process.env.DATABASE_PATH);

try {
  new Intl.DateTimeFormat('en', { timeZone: CLINIC_TIMEZONE }).format(new Date());
} catch {
  throw new Error(`Invalid CLINIC_TIMEZONE: ${CLINIC_TIMEZONE}`);
}
