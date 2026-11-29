import { getOwner } from "@/lib/auth/owner";
import { privateJson } from "@/lib/http";

export const dynamic = "force-dynamic";

// Which account this browser's session is for now, or null: asked by a page
// that was rendered for one, to find out that it no longer is
// (src/components/account/account-guard.tsx). A session that could not be
// checked is an error, not null: nothing is concluded from it.
export async function GET() {
  try {
    return privateJson({ account: (await getOwner())?.id ?? null });
  } catch {
    return privateJson({ error: "The session could not be checked." }, { status: 503 });
  }
}
