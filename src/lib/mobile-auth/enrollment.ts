import { createHash, randomBytes } from "node:crypto";
import { AttemptLimiter } from "@/lib/auth/rate-limit";
import { emailError, handleError, normalizeEmail, passwordError } from "@/lib/settings/validate";
import type { Mailer } from "@/lib/email";

export type Action = "register" | "verify-email" | "resend-verification";
export type Enrollment = {
  enabled: boolean;
  origin: string;
  mailer?: Mailer;
  defer: (work: () => Promise<void>) => void;
  hash: (password: string) => Promise<string>;
  verify: (hash: string | undefined, password: string) => Promise<boolean>;
  register: (email: string, username: string, hash: string, digest: string) => Promise<boolean>;
  pendingHash: (email: string) => Promise<string | undefined>;
  resend: (email: string, digest: string) => Promise<boolean>;
  consume: (digest: string, hash: string) => Promise<boolean>;
};

function json(status: number, body: Record<string, boolean | string>) {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}
export const unavailable = () => json(503, {
  code: "UNAVAILABLE", message: "Account service unavailable. Please try again later.",
});
const invalid = (message: string) => json(400, { code: "INVALID_REQUEST", message });
const accepted = () => json(202, { verificationRequired: true });
const digest = (token: string) =>
  createHash("sha256").update("selah:verify_email:v1:").update(token).digest("hex");

// Bound actual bytes even on chunked requests. Never log bodies or database errors.
async function readBody(request: Request): Promise<Record<string, unknown> | undefined> {
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return;
  const reader = request.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      bytes += part.value.byteLength;
      if (bytes > 8192) {
        await reader.cancel();
        return;
      }
      text += decoder.decode(part.value, { stream: true });
    }
    const body: unknown = JSON.parse(text + decoder.decode());
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    return;
  } finally {
    reader.releaseLock();
  }
}

// Per-process development safeguards. Deploy a shared limiter before public rollout.
export function enrollmentHandler() {
  const mail = new AttemptLimiter(3, 900_000);
  const attempts = new AttemptLimiter(10, 900_000);
  const budget = new AttemptLimiter(60, 60_000);
  let busy = 0;
  return async function handle(request: Request, action: Action, deps: Enrollment): Promise<Response> {
    if (action === "register" && !deps.enabled) {
      return json(403, { code: "REGISTRATION_DISABLED", message: "Registration is closed." });
    }
    if (action !== "verify-email" && !deps.mailer) return unavailable();
    const body = await readBody(request);
    const fields = ["email", "password"];
    if (action === "register") fields.push("username");
    if (action === "verify-email") fields.push("token");
    if (!body || Object.keys(body).some((key) => !fields.includes(key)) ||
        typeof body.email !== "string" || typeof body.password !== "string") {
      return invalid("Check the request fields and JSON format.");
    }
    const email = normalizeEmail(body.email);
    const password = body.password;
    // Restrict SMTP recipients to one plain mailbox, without display-name syntax.
    if (emailError(email) || !/^[a-z0-9._%+'-]+@[a-z0-9.-]+$/.test(email)) {
      return invalid("Enter a valid email address.");
    }
    const problem = passwordError(password);
    if (problem) return invalid(problem);
    const username = typeof body.username === "string" ? body.username : "";
    if (action === "register") {
      const error = handleError(username);
      if (error) return invalid(error);
    }
    const token = typeof body.token === "string" ? body.token : "";
    if (action === "verify-email" && !/^[A-Za-z0-9_-]{43}$/.test(token)) {
      return invalid("Check your verification link.");
    }
    const limiter = action === "verify-email" ? attempts : mail;
    if (busy >= 4 || budget.blocked("all") || limiter.blocked(email)) {
      return json(429, { code: "RATE_LIMITED", message: "Please wait before trying again." });
    }
    limiter.record(email);
    budget.record("all");
    busy++;
    try {
      if (action === "verify-email") {
        const hash = await deps.pendingHash(email);
        const match = await deps.verify(hash, password);
        if (!match || !hash || !await deps.consume(digest(token), hash)) {
          return json(400, { code: "VERIFICATION_FAILED", message: "Check your details or request a new link." });
        }
        return json(200, { emailVerified: true });
      }

      const raw = randomBytes(32).toString("base64url");
      let send = false;
      if (action === "register") {
        send = await deps.register(email, username, await deps.hash(password), digest(raw));
      } else {
        // Prevent arbitrary callers from invalidating another person's active link.
        const hash = await deps.pendingHash(email);
        if (await deps.verify(hash, password) && hash) send = await deps.resend(email, digest(raw));
      }
      const mailer = deps.mailer;
      if (send && mailer) {
        const link = new URL("/mobile-auth/verify", deps.origin);
        link.hash = raw;
        deps.defer(async () => {
          try {
            await mailer.send({
              to: email,
              subject: "Verify your Selah account",
              text: [
                "Open this link and enter your signup email and password to verify your Selah account.",
                link.href,
                "This single-use link expires in 24 hours. If you did not register, ignore this message.",
              ].join("\n\n"),
            });
          } catch {
            console.error("Mobile verification delivery failed. A replacement link may be requested.");
          }
        });
      }
      // Same response for duplicate accounts, reserved names and unknown resend addresses.
      return accepted();
    } catch {
      return unavailable();
    } finally {
      busy--;
    }
  };
}
