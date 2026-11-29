import type { NextRequest } from "next/server";

import { ACCOUNT_HEADER, OTHER_ACCOUNT_REQUEST } from "@/lib/account";
import { getOwner, type Owner } from "@/lib/auth/owner";
import { privateJson } from "@/lib/http";

// The editor's data routes are the owner's alone, like the editor: a
// visitor gets a 401 and nothing else.
export async function ownerOr401(): Promise<Owner | Response> {
  const owner = await getOwner();
  return owner ?? privateJson({ error: "Sign in to use the editor." }, { status: 401 });
}

// For what is an account's own, or sends what an account wrote: a page that
// another account opened gets a 409.
export function otherAccount(request: NextRequest, owner: Owner): Response | undefined {
  return request.headers.get(ACCOUNT_HEADER) === owner.id
    ? undefined
    : privateJson({ error: OTHER_ACCOUNT_REQUEST }, { status: 409 });
}
