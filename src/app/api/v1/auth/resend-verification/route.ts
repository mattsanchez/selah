import { enrollmentPost } from "@/lib/mobile-auth/server";

export const runtime = "nodejs";

export function POST(request: Request) {
  return enrollmentPost(request, "resend-verification");
}
