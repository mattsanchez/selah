import { createHash, randomBytes } from "node:crypto";
import { AttemptLimiter } from "@/lib/auth/rate-limit";
import { emailError, normalizeEmail, passwordError } from "@/lib/settings/validate";
import { json, readBody, unavailable } from "./http";

export type Operation = "login" | "refresh" | "me" | "logout";
type Credential = { password_hash: string; session_version: number; verified: boolean };
type Member = { id: string; handle: string; email: string };
export type SessionStore = {
  credentials(email: string): Promise<Credential | undefined>;
  verify(hash: string | undefined, password: string): Promise<boolean>;
  start(email: string, hash: string, version: number, access: string, refresh: string): Promise<boolean>;
  rotate(previous: string, access: string, refresh: string): Promise<boolean>;
  resolve(access: string): Promise<Member | undefined>;
  logout(access: string): Promise<boolean>;
};

const invalid = () => json(400, { code: "INVALID_REQUEST", message: "Check the request fields." });
const expired = () => json(401, { code: "SESSION_EXPIRED", message: "Please sign in again." });
const denied = () => json(401, { code: "INVALID_CREDENTIALS", message: "Incorrect email or password." });
const limited = () => json(429, { code: "RATE_LIMITED", message: "Please wait before trying again." });
const raw = () => randomBytes(32).toString("base64url");
const digest = (purpose: "access" | "refresh", token: string) =>
  createHash("sha256").update("selah:" + purpose + ":v1:").update(token).digest("hex");
export const accessDigest = (token: string) => digest("access", token);
const profile = (row: Member) => ({
  id: row.id, username: row.handle, email: row.email, role: "member", emailVerified: true,
});

export function sessionHandler() {
  const failures = new AttemptLimiter(10, 15 * 60_000);
  const budget = new AttemptLimiter(60, 60_000);
  let active = 0;

  return async (request: Request, action: Operation, db: SessionStore): Promise<Response> => {
    try {
      if (action === "me" || action === "logout") {
        const bearer = /^Bearer ([a-zA-Z0-9_-]{43})$/i.exec(request.headers.get("authorization") ?? "");
        if (!bearer) return expired();
        const access = accessDigest(bearer[1]);
        if (action === "logout") {
          // Also allow sign-out just after access expiry. Never return session details.
          await db.logout(access);
          return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
        }
        const member = await db.resolve(access);
        return member ? json(200, profile(member)) : expired();
      }

      const body = await readBody(request);
      if (!body) return invalid();
      const accessToken = raw();
      const refreshToken = raw();
      const access = digest("access", accessToken);
      const refresh = digest("refresh", refreshToken);
      if (action === "login") {
        if (Object.keys(body).length !== 2 || typeof body.email !== "string" ||
            typeof body.password !== "string") return invalid();
        const email = normalizeEmail(body.email);
        if (emailError(email) || passwordError(body.password)) return denied();
        if (active >= 4 || budget.blocked("login") || failures.blocked(email)) return limited();
        budget.record("login");
        failures.record(email);
        active++;
        try {
          const row = await db.credentials(email);
          // Existing helper performs decoy Argon2 verification for unknown users.
          const valid = await db.verify(row?.password_hash, body.password);
          if (!row || !valid) return denied();
          if (!row.verified) {
            return json(403, { code: "EMAIL_NOT_VERIFIED", message: "Verify your email before signing in." });
          }
          if (!await db.start(email, row.password_hash, row.session_version, access, refresh)) return denied();
          failures.reset(email);
        } finally {
          active--;
        }
      } else {
        if (Object.keys(body).length !== 1 || typeof body.refreshToken !== "string" ||
            !/^[a-zA-Z0-9_-]{43}$/.test(body.refreshToken)) return expired();
        // Return normally on replay so the database commits family revocation.
        if (!await db.rotate(digest("refresh", body.refreshToken), access, refresh)) return expired();
      }
      const member = await db.resolve(access);
      if (!member) return expired();
      return json(200, { user: profile(member), accessToken, refreshToken, expiresIn: 900 });
    } catch {
      // Drizzle errors may include credentials or token digests.
      return unavailable();
    }
  };
}
