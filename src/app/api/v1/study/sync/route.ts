import { handleSync } from "@/lib/study-sync/protocol";
import { authorize } from "@/lib/study-sync/server";

export const runtime = "nodejs";

export function POST(request: Request) {
  return handleSync(request, authorize);
}
