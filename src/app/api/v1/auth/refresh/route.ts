import { sessionRequest } from "@/lib/mobile-auth/session-server";

export const runtime = "nodejs";

export function POST(request: Request) {
  return sessionRequest(request, "refresh");
}
