import type Database from 'better-sqlite3';

// better-sqlite3 compiles SQL on every prepare() call. Hot read paths (per-frame
// lifecycle logging, per-turn lookups, outbox dispatch, health checks) reuse the
// same SQL text constantly, so statements are compiled once per database and
// reused. Write paths that run once per user mutation keep inline prepare()
// calls for readability; their cost is dominated by the surrounding transaction.
const statementCaches = new WeakMap<Database.Database, Map<string, Database.Statement>>();

/** Returns a cached prepared statement for `sql`, compiling it only the first time per database. */
export function cachedStatement(database: Database.Database, sql: string): Database.Statement {
  let cache = statementCaches.get(database);
  if (!cache) {
    cache = new Map<string, Database.Statement>();
    statementCaches.set(database, cache);
  }
  let statement = cache.get(sql);
  if (!statement) {
    statement = database.prepare(sql);
    cache.set(sql, statement);
  }
  return statement;
}
