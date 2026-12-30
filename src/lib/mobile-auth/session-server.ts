import { sql } from "drizzle-orm";
import { loginDb } from "@/db/app";
import { verifyPassword } from "@/lib/auth/password";
import { hosted } from "@/lib/env";
import { googleSession } from "./google";
import { unavailable } from "./http";
import { sessionHandler, type Operation } from "./sessions";

const handle = sessionHandler();

export async function sessionRequest(request: Request, action: Operation) {
  try {
    const url = new URL(request.url);
    const local = process.env.NODE_ENV === "development" && !hosted() &&
      process.env.SELAH_MOBILE_MAIL_STUB === "true" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !local) return unavailable();
    const google = /^Bearer (google[.]v1[.][A-Za-z0-9_.-]+)$/i.exec(request.headers.get("authorization") ?? "");
    if (google && (action === "me" || action === "logout")) {
      return await googleSession(google[1], action === "logout");
    }
    const db = loginDb();
    const ok = async (query: ReturnType<typeof sql>) =>
      (await db.execute<{ ok: boolean }>(query))[0]?.ok === true;

    return await handle(request, action, {
      verify: verifyPassword,
      credentials: async (email) => {
        const rows = await db.execute<{ password_hash: string; session_version: number; verified: boolean }>(
          sql`select password_hash, session_version, verified from selah.mobile_credentials(${email})`,
        );
        return rows[0];
      },
      start: (email, hash, version, access, refresh) =>
        ok(sql`select selah.mobile_start(${email}, ${hash}, ${version}, ${access}, ${refresh}) as ok`),
      rotate: (previous, access, refresh) =>
        ok(sql`select selah.mobile_rotate(${previous}, ${access}, ${refresh}) as ok`),
      logout: (access) => ok(sql`select selah.mobile_logout(${access}) as ok`),
      resolve: async (access) => {
        const rows = await db.execute<{ id: string; email: string; handle: string }>(
          sql`select id, email, handle from selah.mobile_resolve(${access})`,
        );
        return rows[0];
      },
    });
  } catch {
    return unavailable();
  }
}
