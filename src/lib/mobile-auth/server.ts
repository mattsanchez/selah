import { sql } from "drizzle-orm";
import { after } from "next/server";
import { loginDb } from "@/db/app";
import { hashPassword, verifyPassword } from "@/lib/auth/password";
import { getMailer } from "@/lib/email";
import { emailConfig, hosted, publicUrl } from "@/lib/env";
import { type Action, enrollmentHandler, unavailable } from "./enrollment";

const handle = enrollmentHandler();

export async function enrollmentPost(request: Request, action: Action) {
  try {
    const enabled = process.env.SELAH_PUBLIC_REGISTRATION === "true";
    if (action === "register" && !enabled) {
      return Response.json({ code: "REGISTRATION_DISABLED", message: "Registration is closed." },
        { status: 403, headers: { "Cache-Control": "private, no-store" } });
    }
    // Mobile-only stub avoids enabling Auth.js email login on a local installation.
    const stub = process.env.SELAH_MOBILE_MAIL_STUB === "true";
    const origin = publicUrl() ?? (stub ? "http://localhost:3000" : undefined);
    if (!origin) return unavailable();
    if (stub) {
      const loopback = (url: string) => ["localhost", "127.0.0.1", "[::1]"].includes(new URL(url).hostname);
      if (hosted() || process.env.NODE_ENV === "production" || !loopback(origin) || !loopback(request.url)) {
        return unavailable();
      }
    } else if (!origin.startsWith("https:") || new URL(request.url).protocol !== "https:") {
      return unavailable();
    }
    const config = stub ? { transport: "stub" as const, from: "Selah <selah@localhost>" } : emailConfig();
    if (!stub && config?.transport === "stub") return unavailable();
    const db = loginDb();
    const ok = async (query: ReturnType<typeof sql>) =>
      (await db.execute<{ ok: boolean }>(query))[0]?.ok === true;
    return await handle(request, action, {
      enabled, origin, mailer: config ? getMailer(config) : undefined,
      defer: (work) => after(work),
      hash: hashPassword,
      verify: verifyPassword,
      register: (email, username, hash, digest) =>
        ok(sql`select selah.mobile_register(${email}, ${username}, ${hash}, ${digest}) as ok`),
      pendingHash: async (email) => {
        const rows = await db.execute<{ password_hash: string }>(
          sql`select password_hash from selah.mobile_credentials(${email}) where verified = false`,
        );
        return rows[0]?.password_hash;
      },
      resend: (email, digest) =>
        ok(sql`select selah.mobile_request_token(${email}, 'verify_email', ${digest}) as ok`),
      consume: (digest, hash) =>
        ok(sql`select selah.mobile_consume_token('verify_email', ${digest}, ${hash}) as ok`),
    });
  } catch {
    // Drizzle errors can include parameter values. Never forward or log them.
    return unavailable();
  }
}
