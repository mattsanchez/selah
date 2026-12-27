import { NextResponse, type NextRequest } from "next/server";

import { loginDb } from "@/db/app";
import { hosted } from "@/lib/env";
import { refreshedCookies } from "@/lib/identity/session";
import { ownerExists } from "@/lib/owner";

// Responses that a shared cache may keep, or that are no one's: no session is
// refreshed for these, as its cookies would be kept with them.
const SHARED = /(\/og\.png|\.xml|\.txt)$|^\/(api\/(health|auth)|auth)(\/|$)/;

// A page cannot set cookies, so a session is refreshed on the way to it, for
// the page and for the browser. This decides nothing about who may see what.
async function refreshSession(request: NextRequest) {
  if (request.nextUrl.pathname.startsWith("/api/v1/auth/") || request.nextUrl.pathname === "/api/v1/study/sync") return NextResponse.next();
  if (SHARED.test(request.nextUrl.pathname)) return NextResponse.next();
  const cookies = await refreshedCookies(request).catch(() => []);
  for (const { name, value } of cookies) {
    if (value) request.cookies.set(name, value);
    else request.cookies.delete(name);
  }
  const response = NextResponse.next({ request });
  for (const { name, value, options } of cookies) response.cookies.set(name, value, options);
  return response;
}

// Until the owner account exists, every page leads to the setup screen.
// Hosted there is none, and sessions are refreshed instead. This is all the
// proxy does: who may see what is decided by requireOwner
// (src/lib/auth/owner.ts), route by route.
export async function proxy(request: NextRequest) {
  if (hosted()) return refreshSession(request);
  const { pathname } = request.nextUrl;
  if (pathname === "/setup" || pathname === "/api/health") return NextResponse.next();

  try {
    if (await ownerExists(loginDb())) return NextResponse.next();
  } catch {
    // The database is unreachable or not migrated; let the route report it.
    return NextResponse.next();
  }

  if (pathname.startsWith("/api/v1/auth/")) {
    return NextResponse.json(
      { code: "SETUP_REQUIRED", message: "This site is not set up yet." },
      { status: 503, headers: { "Cache-Control": "private, no-store" } },
    );
  }
  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "This site is not set up yet." }, { status: 503 });
  }
  const setup = request.nextUrl.clone();
  setup.pathname = "/setup";
  setup.search = "";
  return NextResponse.redirect(setup);
}

export const config = {
  // Everything except the build's static files.
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
