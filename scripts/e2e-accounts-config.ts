import { databaseUrl } from "../src/lib/env";
import { loadEnv } from "./load-env";

// What scripts/e2e-accounts.ts and the tests in e2e/accounts/ agree on. Here,
// not in e2e/, which the Docker build does not have.

export const MEMBER = { email: "member@selah.test" } as const;
// Given to that one server, on 127.0.0.1, and to no install.
export const ACCOUNTS_SECRET = "selah-e2e-accounts-server-only-not-a-real-secret";
export const ACCOUNTS_DATA_DIR = ".data/e2e-accounts";

// The fixture database's neighbour, e.g. selah -> selah_accounts.
export function accountsUrl(): string {
  loadEnv();
  const url = new URL(databaseUrl());
  url.pathname = `${url.pathname}_accounts`;
  return url.toString();
}
