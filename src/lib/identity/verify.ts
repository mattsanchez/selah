import {
  createRemoteJWKSet,
  errors,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";

// Verifying a sign-in token, the first step of knowing who a request to a
// hosted install is for: see docs/authorization.md.
//
// The output is a VerifiedIdentity: the issuer, the subject it vouches for and
// the session the token belongs to. Nothing else in a token is trusted, its
// email least of all: a VerifiedIdentity becomes a Selah user only through
// selah.resolve_session() (resolveSession in src/db/viewer.ts), which looks up
// an explicit binding in `user_identity` and never matches by email.

declare const verified: unique symbol;

// Only verifyToken below makes one; the brand keeps any other object, such
// as a token's unverified payload, from passing for it.
export type VerifiedIdentity = {
  // The token's exact issuer: the `provider` of its row in `user_identity`.
  readonly issuer: string;
  readonly subject: string;
  // Which of the subject's sign-ins the token is of.
  readonly sessionId: string;
  readonly [verified]: true;
};

export type TokenVerifierOptions = {
  // The exact `iss` the tokens must carry, e.g. https://<ref>.supabase.co/auth/v1.
  issuer: string;
  // The social provider the person must have signed in with, and the only one
  // their account at the issuer may have, e.g. "google".
  signInProvider: string;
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
  | "bad-session"
  | "anonymous"
  | "not-authenticated"
  | "wrong-provider"
  // The issuer's keys could not be fetched: nothing is known about the token.
  | "unavailable";

export type VerifyResult =
  | { ok: true; identity: VerifiedIdentity }
  | { ok: false; reason: TokenRejection };

// The keys of a Supabase project, fetched from its JWKS endpoint and cached
// by jose. Requires the project's asymmetric signing keys; a project still on
// the legacy shared secret has none here, and every token is refused.
export function supabaseJwks(issuer: string): JWTVerifyGetKey {
  const keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), { timeoutDuration: 5000 });
  return async (header, token) => {
    try {
      return await keys(header, token);
    } catch (error) {
      // A token's own fault is told apart from keys that could not be had.
      if (error instanceof errors.JWKSNoMatchingKey || error instanceof errors.JWKSTimeout) throw error;
      if (error instanceof errors.JOSENotSupported) throw error;
      throw new KeysUnavailable("The issuer's signing keys could not be fetched", { cause: error });
    }
  };
}

class KeysUnavailable extends Error {
  name = "KeysUnavailable";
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
  if (error instanceof errors.JWKSTimeout || error instanceof KeysUnavailable) return "unavailable";
  return "malformed";
}

// How the person signed in, from claims that are the issuer's own and not the
// user's to edit (as user_metadata is): by OAuth and nothing else, with an
// account that has this one provider and was not joined with another.
function signedInWith(payload: JWTPayload, provider: string): boolean {
  const { amr, app_metadata: metadata } = payload as {
    amr?: unknown;
    app_metadata?: { provider?: unknown; providers?: unknown };
  };
  if (!Array.isArray(amr) || amr.length === 0) return false;
  if (!amr.every((entry) => (entry as { method?: unknown } | null)?.method === "oauth")) return false;
  const providers = metadata?.providers;
  return metadata?.provider === provider && Array.isArray(providers) && providers.length === 1 && providers[0] === provider;
}

// Checks a token's signature against the issuer's keys, an asymmetric
// algorithm, the issuer, the audience, its expiry, a UUID subject and session,
// and that it is of someone who signed in (not anonymously) with the one
// provider allowed. Any doubt is a refusal.
export async function verifyToken(
  token: string,
  options: TokenVerifierOptions,
): Promise<VerifyResult> {
  if (!options.issuer || !options.signInProvider) throw new Error("verifyToken needs an issuer and a sign-in provider");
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
  if (payload.is_anonymous !== undefined && payload.is_anonymous !== false) return { ok: false, reason: "anonymous" };
  // Supabase's own role claim: "authenticated" for a signed-in user.
  if (payload.role !== "authenticated") {
    return { ok: false, reason: "not-authenticated" };
  }
  if (!signedInWith(payload, options.signInProvider)) return { ok: false, reason: "wrong-provider" };
  if (typeof payload.session_id !== "string" || !UUID.test(payload.session_id)) {
    return { ok: false, reason: "bad-session" };
  }
  const identity = {
    issuer: options.issuer,
    subject: payload.sub.toLowerCase(),
    sessionId: payload.session_id.toLowerCase(),
  } as VerifiedIdentity;
  return { ok: true, identity: Object.freeze(identity) };
}
