import Database from 'better-sqlite3';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATABASE_PATH } from '../config.js';

export interface OpenDatabaseOptions {
  databasePath?: string;
  initializeSchema?: boolean;
}

const schemaPath = fileURLToPath(new URL('./schema.sql', import.meta.url));

export function openDatabase(options: OpenDatabaseOptions = {}): Database.Database {
  const databasePath = options.databasePath ?? DATABASE_PATH;
  if (databasePath !== ':memory:') {
    mkdirSync(path.dirname(path.resolve(databasePath)), { recursive: true });
  }

  const database = new Database(databasePath);
  database.pragma('foreign_keys = ON');
  database.pragma('busy_timeout = 5000');
  database.pragma('journal_mode = WAL');
  // WAL pairs with synchronous=NORMAL: full durability for committed transactions
  // with far fewer fsyncs than the default synchronous=FULL.
  database.pragma('synchronous = NORMAL');

  if (options.initializeSchema !== false) {
    try {
      database.exec(readFileSync(schemaPath, 'utf8'));
    } catch (error) {
      database.close();
      throw new Error('Failed to initialize ClinicLoop SQLite schema.', { cause: error });
    }
  }

  return database;
}

export function bindSmsEnvironment(database: Database.Database, mode: 'mock' | 'twilio'): void {
  database.transaction(() => {
    const current = database.prepare('SELECT mode FROM sms_environment').get() as {mode: string} | undefined;
    if (current?.mode === mode) return;
    // An unmarked legacy database may contain test destinations, queued or failed messages.
    const occupied = database.prepare(`SELECT 1 FROM appointments UNION ALL SELECT 1 FROM waitlist
      UNION ALL SELECT 1 FROM sms_outbox LIMIT 1`).get();
    if (current || (mode === 'twilio' && occupied)) {
      throw new Error('SMS environment mismatch. Choose a fresh DATABASE_PATH for this SMS mode.');
    }
    database.prepare('INSERT INTO sms_environment VALUES (1, ?)').run(mode);
  }).immediate();
}
