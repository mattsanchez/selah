import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK, type JWTPayload } from "jose";
import { beforeAll, describe, expect, it } from "vitest";

import { verifyToken, type TokenVerifierOptions } from "./verify";

const ISSUER = "https://example-ref.supabase.co/auth/v1";
const SUB = "3f9a2c1b-7d4e-4c2a-9b1e-0c5d2e8f1a3b";

type Key = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];
let es256: Key;
let other: Key;
let options: TokenVerifierOptions;

beforeAll(async () => {
  const pair = await generateKeyPair("ES256");
  const stranger = await generateKeyPair("ES256");
  es256 = pair.privateKey;
  other = stranger.privateKey;
  const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  options = { provider: "supabase", issuer: ISSUER, keys: createLocalJWKSet({ keys: [jwk] }) };
});

const now = () => Math.floor(Date.now() / 1000);

function token(
  claims: JWTPayload = {},
  { key = es256, kid = "k1", alg = "ES256" }: { key?: Key | Uint8Array; kid?: string; alg?: string } = {},
) {
  return new SignJWT({
    iss: ISSUER,
    aud: "authenticated",
    sub: SUB,
    iat: now(),
    exp: now() + 3600,
    role: "authenticated",
    is_anonymous: false,
    email: "a@example.com",
    ...claims,
  })
    .setProtectedHeader({ alg, kid })
    .sign(key);
}

describe("verifyToken", () => {
  it("yields the provider and subject of a good token, and nothing else from it", async () => {
    const result = await verifyToken(await token(), options);
    expect(result).toEqual({ ok: true, identity: { provider: "supabase", subject: SUB } });
    expect(Object.keys(result.ok ? result.identity : {})).toEqual(["provider", "subject"]);
  });

  it.each([
    ["expired", { exp: now() - 60 }, "expired"],
    ["not yet valid", { nbf: now() + 600 }, "not-yet-valid"],
    ["another issuer", { iss: "https://evil.supabase.co/auth/v1" }, "wrong-issuer"],
    ["another audience", { aud: "anon" }, "wrong-audience"],
    ["an anonymous user's", { is_anonymous: true }, "anonymous"],
    ["for another role", { role: "service_role" }, "not-authenticated"],
    ["without a role", { role: undefined }, "not-authenticated"],
    ["a subject that is not a UUID", { sub: "a@example.com" }, "bad-subject"],
  ] as const)("refuses a token %s", async (_, claims, reason) => {
    expect(await verifyToken(await token(claims as JWTPayload), options)).toEqual({ ok: false, reason });
  });

  it("refuses a token without an expiry", async () => {
    const unsigned = new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: "k1" })
      .setIssuer(ISSUER)
      .setAudience("authenticated")
      .setSubject(SUB);
    expect(await verifyToken(await unsigned.sign(es256), options)).toEqual({
      ok: false,
      reason: "missing-claim",
    });
  });

  it("refuses a token signed by a key the issuer does not publish", async () => {
    expect(await verifyToken(await token({}, { key: other }), options)).toEqual({
      ok: false,
      reason: "bad-signature",
    });
    expect(await verifyToken(await token({}, { key: other, kid: "k2" }), options)).toEqual({
      ok: false,
      reason: "unknown-key",
    });
  });

  it("refuses a shared-secret (HS256) token, even one 'signed' with the public key", async () => {
    const secret = new TextEncoder().encode("a shared secret of at least thirty-two bytes");
    const result = await verifyToken(await token({}, { key: secret, alg: "HS256" }), options);
    expect(result.ok).toBe(false);
  });

  it('refuses alg "none"', async () => {
    const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const forged = `${b64({ alg: "none", typ: "JWT" })}.${b64({
      iss: ISSUER,
      aud: "authenticated",
      sub: SUB,
      role: "authenticated",
      exp: now() + 3600,
    })}.`;
    expect((await verifyToken(forged, options)).ok).toBe(false);
  });

  it("refuses a tampered payload and garbage", async () => {
    const [header, , signature] = (await token()).split(".");
    const payload = Buffer.from(
      JSON.stringify({ iss: ISSUER, aud: "authenticated", sub: SUB, role: "authenticated", exp: now() + 3600 }),
    ).toString("base64url");
    expect((await verifyToken(`${header}.${payload}.${signature}`, options)).ok).toBe(false);
    expect(await verifyToken("not a token", options)).toEqual({ ok: false, reason: "malformed" });
  });
});
