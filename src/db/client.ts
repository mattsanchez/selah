import { drizzle, type PostgresJsQueryResultHKT } from "drizzle-orm/postgres-js";
import type { PgDatabase } from "drizzle-orm/pg-core";
import postgres from "postgres";

import { databaseUrl } from "@/lib/env";

import * as schema from "./schema";

export function createDb(
  url: string = databaseUrl(),
  options: postgres.Options<Record<string, never>> = {},
) {
  const client = postgres(url, { onnotice: () => {}, ...options });
  return { db: drizzle(client, { schema }), client };
}

// What every query function takes: the pool itself, or a transaction on it,
// such as the one asViewer (./viewer.ts) opens for a viewer.
export type Db = PgDatabase<PostgresJsQueryResultHKT, typeof schema>;

// Cached on globalThis so dev-server reloads reuse one connection pool.
const globalForDb = globalThis as typeof globalThis & {
  selahDb?: ReturnType<typeof createDb>;
};

export function getDb(): Db {
  globalForDb.selahDb ??= createDb();
  return globalForDb.selahDb.db;
}
