import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appUrl, ensureAppLogin } from "../../scripts/app-login";
import { seedUsers } from "./testing/matrix";
import {
  ADMIN_URL, connect, createDatabase, dropDatabase, endAdmin, migrateTo,
  scratchName, urlFor, type Connection,
} from "./testing/scratch";

// Only use a disposable cluster: ensureAppLogin changes cluster-wide credentials.
const slow = 180_000;
const digest = (n: number) => n.toString(16).padStart(64, "0");
// Synthetic verifiers only. Real Argon2 verification belongs in the server.
const verifier = "$argon2id$test-only";
describe.skipIf(!ADMIN_URL)("mobile database boundary", { timeout: slow }, () => {
  let name = "";
  let admin: Connection;
  let app: Connection;
  beforeAll(async () => {
    name = scratchName("mobile");
    await createDatabase(name);
    await migrateTo(urlFor(name));
    admin = connect(urlFor(name));
    const url = appUrl({ DATABASE_URL: urlFor(name) });
    await ensureAppLogin(admin.db, url);
    app = connect(url, 8);
    await seedUsers(admin.sql);
  }, slow);
  afterAll(async () => {
    await app?.end();
    await admin?.end();
    if (name) await dropDatabase(name).catch(() => {});
    await endAdmin();
  }, slow);

  const register = async (email: string, handle: string, n: number) =>
    (await app.sql`select selah.mobile_register(${email}, ${handle}, ${verifier}, ${digest(n)}) as ok`)[0].ok;
  const verify = async (n: number) =>
    (await app.sql`select selah.mobile_consume_token('verify_email', ${digest(n)}, ${verifier}) as ok`)[0].ok;
  const login = async (email: string, n: number) =>
    (await app.sql`select selah.mobile_start(${email}, ${verifier}, 1, ${digest(n)}, ${digest(n+1)}) as ok`)[0].ok;
  const resolve = (n: number) => app.sql`select * from selah.mobile_resolve(${digest(n)})`;
  const rotate = async (old: number, next: number) =>
    (await app.sql`select selah.mobile_rotate(${digest(old)}, ${digest(next)}, ${digest(next+1)}) as ok`)[0].ok;

  it("denies raw reads and excludes owner and social credentials", async () => {
    await expect(app.sql`select * from mobile_session`).rejects.toMatchObject({ code: "42501" });
    await expect(app.sql`select * from account_token`).rejects.toMatchObject({ code: "42501" });
    expect(await app.sql`select * from selah.mobile_credentials('a@example.test')`).toHaveLength(0);
    expect(await app.sql`select * from selah.mobile_credentials('b@example.test')`).toHaveLength(0);
    expect(await register("a@example.test", "takeover", 1)).toBe(false);
    expect(await register("other@example.test", "ana", 2)).toBe(false);
  });

  it("requires single-use verification, enforces member role and rejects expired tokens", async () => {
    const email = "verify@example.test";
    expect(await register(email, "verify", 10)).toBe(true);
    expect((await admin.sql`select role from "user" where email = ${email}`)[0].role).toBe("member");
    expect(await login(email, 11)).toBe(false);
    expect((await app.sql`select selah.mobile_consume_token('reset_password', ${digest(10)}, ${verifier}) as ok`)[0].ok).toBe(false);
    await admin.sql`update account_token set expires_at = now() where token_hash = ${digest(10)}`;
    expect(await verify(10)).toBe(false);
    await app.sql`select selah.mobile_request_token(${email}, 'verify_email', ${digest(13)})`;
    expect(await verify(13)).toBe(true);
    expect(await verify(13)).toBe(false);
  });

  it("revokes only the replayed family and supports individual logout", async () => {
    const email = "rotate@example.test";
    await register(email, "rotate", 20);
    await verify(20);
    expect(await login(email, 21)).toBe(true);
    expect(await login(email, 23)).toBe(true);
    expect(await rotate(22, 25)).toBe(true);
    expect(await resolve(21)).toHaveLength(0);
    expect(await resolve(25)).toHaveLength(1);
    expect(await rotate(22, 27)).toBe(false);
    expect(await resolve(25)).toHaveLength(0);
    expect(await resolve(23)).toHaveLength(1);
    await app.sql`select selah.mobile_logout(${digest(23)})`;
    expect(await rotate(24, 29)).toBe(false);
  });

  it("invalidates every device after reset and rejects stale login proofs", async () => {
    const email = "reset@example.test";
    await register(email, "reset", 40);
    await verify(40);
    expect(await login(email, 41)).toBe(true);
    expect(await login(email, 43)).toBe(true);
    await app.sql`select selah.mobile_request_token(${email}, 'reset_password', ${digest(45)})`;
    expect((await app.sql`select selah.mobile_consume_token('reset_password', ${digest(45)}, ${verifier+"2"}) as ok`)[0].ok).toBe(true);
    expect(await resolve(41)).toHaveLength(0);
    expect(await rotate(44, 46)).toBe(false);
    expect(await login(email, 48)).toBe(false);
  });

  it("checks the verifier before deletion and respects suspension", async () => {
    const email = "disabled@example.test";
    await register(email, "disabled", 50);
    await verify(50);
    expect(await login(email, 51)).toBe(true);
    expect((await app.sql`select selah.mobile_delete(${digest(51)}, 'wrong') as ok`)[0].ok).toBe(false);
    await admin.sql`update "user" set disabled_at = now() where email = ${email}`;
    expect(await resolve(51)).toHaveLength(0);
    expect(await login(email, 53)).toBe(false);
    await admin.sql`update "user" set disabled_at = null where email = ${email}`;
    expect(await rotate(52, 55)).toBe(false);
    expect(await login(email, 57)).toBe(true);
    expect((await app.sql`select selah.mobile_delete(${digest(57)}, ${verifier}) as ok`)[0].ok).toBe(true);
    expect(await resolve(57)).toHaveLength(0);
  });
});
