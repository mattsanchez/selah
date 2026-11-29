import { drizzle, type PostgresJsQueryResultHKT } from "drizzle-orm/postgres-js";
import type { PgDatabase } from "drizzle-orm/pg-core";
import postgres from "postgres";

import * as schema from "./schema";

// Opens a pool. For scripts, tests and ./app.ts: the served app reaches the
// database only through the scoped handles of ./app.ts, and ESLint refuses
// this import everywhere else in it.
export function createDb(url: string, options: postgres.Options<Record<string, never>> = {}) {
  const client = postgres(url, { onnotice: () => {}, ...options });
  return { db: drizzle(client, { schema }), client };
}

// What every query function takes: a scoped handle (./viewer.ts), a pool (in
// scripts), or a transaction on either.
export type Db = PgDatabase<PostgresJsQueryResultHKT, typeof schema>;
