import {
  createRemoteJWKSet,
  errors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";

// Verifying a sign-in token, the first step of knowing who a request is for.
// Not yet used by any route: see docs/authorization.md.
//
// The output is a VerifiedIdentity: a provider and the subject it vouches
// for. Nothing else in a token is trusted, its email least of all: a
// VerifiedIdentity becomes a Selah user only through selah.resolve_identity()
// (resolveIdentity in src/db/viewer.ts), which looks up an explicit binding in
// `user_identity` and never matches by email.

declare const verified: unique symbol;

// Only verifyToken below makes one; the brand keeps any other object, such
// as a token's unverified payload, from passing for it.
export type VerifiedIdentity = {
  readonly provider: string;
  readonly subject: string;
  readonly [verified]: true;
};

export type TokenVerifierOptions = {
  // The `provider` of the identities it yields, as `user_identity` stores it.
  provider: string;
  // The exact `iss` the tokens must carry, e.g. https://<ref>.supabase.co/auth/v1.
  issuer: string;
  // The issuer's public keys; see supabaseJwks.
  keys: JWTVerifyGetKey;
  // The exact `aud`. Supabase signs a signed-in user's token for "authenticated".
  audience?: string;
  // How far apart the two clocks may be, in seconds.
  clockToleranceSeconds?: number;
};

// Asymmetric algorithms only. A shared-secret (HS*) token could be made by
// anyone holding the secret, and "none" by anyone at all.
export const ACCEPTED_ALGORITHMS = ["ES256", "RS256", "EdDSA"] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type TokenRejection =
  | "malformed"
  | "bad-signature"
  | "unknown-key"
  | "expired"
  | "not-yet-valid"
  | "wrong-issuer"
  | "wrong-audience"
  | "wrong-algorithm"
  | "missing-claim"
  | "bad-subject"
  | "anonymous"
  | "not-authenticated";

export type VerifyResult =
  | { ok: true; identity: VerifiedIdentity }
  | { ok: false; reason: TokenRejection };

// The keys of a Supabase project, fetched from its JWKS endpoint and cached
// by jose. Requires the project's asymmetric signing keys; a project still on
// the legacy shared secret has none here, and every token is refused.
export function supabaseJwks(issuer: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(`${issuer.replace(/\/+$/, "")}/.well-known/jwks.json`));
}

function rejection(error: unknown): TokenRejection {
  if (error instanceof errors.JWTExpired) return "expired";
  if (error instanceof errors.JWTClaimValidationFailed) {
    if (error.claim === "iss") return "wrong-issuer";
    if (error.claim === "aud") return "wrong-audience";
    if (error.claim === "nbf") return "not-yet-valid";
    if (error.claim === "iat") return "not-yet-valid";
    return "missing-claim";
  }
  if (error instanceof errors.JOSEAlgNotAllowed) return "wrong-algorithm";
  if (error instanceof errors.JWKSNoMatchingKey) return "unknown-key";
  if (error instanceof errors.JWSSignatureVerificationFailed) return "bad-signature";
  return "malformed";
}

// Checks a token's signature against the issuer's keys, an asymmetric
// algorithm, the issuer, the audience, its expiry, a UUID subject, and that
// it is a signed-in (not anonymous) user's. Any doubt is a refusal.
export async function verifyToken(
  token: string,
  options: TokenVerifierOptions,
): Promise<VerifyResult> {
  if (!options.provider || !options.issuer) throw new Error("verifyToken needs a provider and an issuer");
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, options.keys, {
      issuer: options.issuer,
      audience: options.audience ?? "authenticated",
      algorithms: [...ACCEPTED_ALGORITHMS],
      requiredClaims: ["exp", "sub"],
      clockTolerance: options.clockToleranceSeconds ?? 5,
    }));
  } catch (error) {
    return { ok: false, reason: rejection(error) };
  }
  if (typeof payload.sub !== "string" || !UUID.test(payload.sub)) {
    return { ok: false, reason: "bad-subject" };
  }
  if (payload.is_anonymous === true) return { ok: false, reason: "anonymous" };
  // Supabase's own role claim: "authenticated" for a signed-in user.
  if (payload.role !== "authenticated") {
    return { ok: false, reason: "not-authenticated" };
  }
  const identity = {
    provider: options.provider,
    subject: payload.sub.toLowerCase(),
  } as VerifiedIdentity;
  return { ok: true, identity: Object.freeze(identity) };
}
