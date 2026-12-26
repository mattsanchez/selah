import { sessionRequest } from "@/lib/mobile-auth/session-server";

export const runtime = "nodejs";

export function GET(request: Request) {
  return sessionRequest(request, "me");
}
