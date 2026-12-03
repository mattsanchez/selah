import type { BrowserContext } from "@playwright/test";
import { encode } from "next-auth/jwt";
import postgres from "postgres";

import { ACCOUNTS_SECRET, MEMBER, accountsUrl } from "../../scripts/e2e-accounts-config";
import { createDb } from "../../src/db/client";
import { TEST_OWNER } from "../../src/db/seed/test-owner";
import { createItem, setVisibility, type ItemVisibility } from "../../src/lib/items/queries";
import { authSecret } from "../../src/lib/secrets";

// Two people, for the journeys in this directory. The owner is the test
// owner; the member exists only in the accounts server's own database, as
// scripts/e2e-accounts.ts makes it. Their session cookies are made here, with
// the secret that server is started with and no other install has.

async function withSql<T>(run: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(accountsUrl(), { max: 1, onnotice: () => {} });
  try {
    return await run(sql);
  } finally {
    await sql.end();
  }
}

export type Person = { id: string; email: string };

export function people(): Promise<{ owner: Person; member: Person }> {
  return withSql(async (sql) => {
    const rows = await sql<Person[]>`select id, email from "user"`;
    const find = (email: string) => rows.find((row) => row.email === email)!;
    return { owner: find(TEST_OWNER.email), member: find(MEMBER.email) };
  });
}

const COOKIE = "authjs.session-token";

export async function sessionCookie(person: Person): Promise<string> {
  const token = { sub: person.id, email: person.email, sessionVersion: 1 };
  return encode({ token, secret: authSecret({ SELAH_SECRET: ACCOUNTS_SECRET }), salt: COOKIE });
}

// The browser's session is this person's from now on, or no one's: what
// signing in or out does, without a page of the app being told.
export async function become(context: BrowserContext, person: Person | null): Promise<void> {
  await context.clearCookies({ name: COOKIE });
  if (!person) return;
  await context.addCookies([
    { name: COOKIE, value: await sessionCookie(person), domain: "127.0.0.1", path: "/", httpOnly: true, sameSite: "Lax" },
  ]);
}

export async function makeItem(
  person: Person,
  input: {
    title?: string;
    markdown: string;
    visibility?: ItemVisibility;
    tags?: { slug: string; name: string }[];
    passages?: { start: number; end: number }[];
  },
): Promise<string> {
  const { db, client } = createDb(accountsUrl(), { max: 1 });
  try {
    const id = await createItem(db, {
      ownerId: person.id,
      kind: "reflection",
      title: input.title ?? "Autosave",
      markdown: input.markdown,
      tags: input.tags,
      passages: input.passages ?? [],
    });
    if (input.visibility) await setVisibility(db, { ownerId: person.id, id }, input.visibility);
    return id;
  } finally {
    await client.end();
  }
}

export const setItemVisibility = async (person: Person, id: string, visibility: ItemVisibility) => {
  const { db, client } = createDb(accountsUrl(), { max: 1 });
  try {
    await setVisibility(db, { ownerId: person.id, id }, visibility);
  } finally {
    await client.end();
  }
};

// A named share, as selah.grant_share() makes one.
export function shareWith(id: string, owner: Person, recipient: Person): Promise<void> {
  return withSql(async (sql) => {
    await sql`insert into item_share (item_id, owner_id, recipient_id) values (${id}, ${owner.id}, ${recipient.id})`;
  });
}

// The share taken back, as selah.revoke_share() does.
export function unshareWith(id: string, recipient: Person): Promise<void> {
  return withSql(async (sql) => {
    await sql`delete from item_share where item_id = ${id} and recipient_id = ${recipient.id}`;
  });
}

// Whose items have this text anywhere in them, as emails.
export function authorsOf(text: string): Promise<string[]> {
  return withSql(async (sql) => {
    const like = `%${text}%`;
    const rows = await sql<{ email: string }[]>`
      select "user".email from item join "user" on "user".id = item.owner_id
      where item.markdown like ${like} or item.title like ${like} or item.note like ${like}`;
    return rows.map((row) => row.email);
  });
}

export function markdownOf(id: string): Promise<string | undefined> {
  return withSql(async (sql) => (await sql<{ markdown: string }[]>`select markdown from item where id = ${id}`)[0]?.markdown);
}

// As the editor in another tab or on another device would save it.
export function saveElsewhere(id: string, markdown: string): Promise<void> {
  return withSql(async (sql) => {
    await sql`update item set markdown = ${markdown}, save_token = gen_random_uuid()::text, updated_at = now() where id = ${id}`;
  });
}
